import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  appendMemoryLimitNote, createWindowsMemoryLimiter, describeMemoryLimitNotice, resolveMemoryLimits,
  WINDOWS_MEMORY_LIMIT_ENV, type MemoryLimitNotice,
} from "./windows-memory-limit.js";
import { HELPER_BOOTSTRAP, HELPER_SOURCE, HELPER_SOURCE_END } from "./windows-memory-limit-helper.js";

const MIB = 2 ** 20;
const GIB = 2 ** 30;
const LIMITS = { processBytes: 300 * MIB, runBytes: 1_000 * MIB };

const HOG = `
const chunks = []; let mb = 0;
while (mb < 600) { chunks.push(Buffer.alloc(20 * 2 ** 20, 1)); mb += 20; }
console.log("reached " + mb);
`;
const CLI = `
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const early = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
console.log("cli " + process.pid);
process.stdin.on("data", () => {
  const hog = spawn(process.execPath, [join(__dirname, "hog.cjs")], { stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  hog.stdout.on("data", chunk => { output += chunk; });
  hog.on("close", code => console.log("hog " + hog.pid + " " + (code === 0 ? output.trim() : "failed")));
});
process.stdin.on("end", () => { early.kill(); process.exit(0); });
`;

function start(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const lines: string[] = [];
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout }).on("line", line => {
    const next = waiting.shift();
    if (next) next(line);
    else lines.push(line);
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  onTestFinished(async () => { child.stdin.end(); await closed; });
  return {
    child, startedAt: new Date().toISOString(),
    nextLine: () => lines.length ? Promise.resolve(lines.shift()!) : new Promise<string>(resolve => waiting.push(resolve)),
  };
}

function fakeHelper(body: string) {
  return () => spawn(process.execPath, ["-e", `
    const send = (...fields) => console.log(fields.join("\\t"));
    let started = false;
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      if (line === "END-OF-SOURCE") { started = true; send("ready"); return; }
      if (!started) return;
      const [id, group, pid] = line.split("\\t");
      ${body}
    });
  `], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
}

const runNotices = (notify: (notice: MemoryLimitNotice) => void) => ({ notify, reached: 0 });

afterEach(() => { vi.unstubAllEnvs(); });

describe("memory limit configuration", () => {
  it.each([
    [undefined, 16, 8 * GIB, 12 * GIB],
    ["", 4, 4 * GIB, 6 * GIB],
    ["2048", 16, 2 * GIB, 12 * GIB],
    ["20480", 16, 20 * GIB, 20 * GIB],
    ["2048,3072", 16, 2 * GIB, 3 * GIB],
    ["3072,2048", 16, 8 * GIB, 12 * GIB],
    ["lots", 16, 8 * GIB, 12 * GIB],
    ["0", 16, 8 * GIB, 12 * GIB],
  ])("reads %j on a computer with %i GB", (configured, total, processBytes, runBytes) => {
    expect(resolveMemoryLimits(configured, total * GIB)).toEqual({ processBytes, runBytes });
  });

  it("can be turned off", () => {
    expect(resolveMemoryLimits(" OFF ", 16 * GIB)).toBeNull();
  });

  it.runIf(process.platform === "win32")("tells only local agents about the limit", () => {
    vi.stubEnv(WINDOWS_MEMORY_LIMIT_ENV, "2048,3072");
    const local = { corpforgeTaskMarkdown: "Task", corpforgeTaskMarkdownAssignment: "Assignment", corpforgeTaskMarkdownCompact: "Compact" };
    appendMemoryLimitNote(local, null);
    for (const [key, original] of Object.entries({ corpforgeTaskMarkdown: "Task", corpforgeTaskMarkdownAssignment: "Assignment", corpforgeTaskMarkdownCompact: "Compact" })) {
      expect(local[key as keyof typeof local]).toMatch(new RegExp(`^${original}\\n.*limit configured on this computer: 2\\.0 GB for one process and 3\\.0 GB for the processes of a run.*do not repeat it unchanged`));
    }
    const remote = {};
    appendMemoryLimitNote(remote, { kind: "remote", transport: "sandbox", remoteCwd: "/workspace" } as Parameters<typeof appendMemoryLimitNote>[1]);
    vi.stubEnv(WINDOWS_MEMORY_LIMIT_ENV, "off");
    const disabled = {};
    appendMemoryLimitNote(disabled, null);
    expect([remote, disabled]).toEqual([{}, {}]);
  });
});

describe("memory limit helper supervision", () => {
  it("keeps the run going and does not restart a helper that cannot start", async () => {
    const launch = vi.fn(() => spawn(process.execPath, ["-e", "console.error('Add-Type is not allowed'); process.exit(1)"], { stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams);
    const limiter = createWindowsMemoryLimiter(launch);
    const notices: MemoryLimitNotice[] = [];
    for (let run = 0; run < 2; run++) {
      await limiter.limit({ run: runNotices(notice => notices.push(notice)), pid: 1, startedAt: "a", limits: LIMITS });
    }
    expect(notices).toEqual(Array(2).fill({ kind: "unavailable", reason: "Add-Type is not allowed" }));
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("stops recording notices at the maximum for one run", async () => {
    const limiter = createWindowsMemoryLimiter(fakeHelper(`
      for (let index = 1; index <= 15; index++) send("reached", group, "process", index, "tool.exe");
      send("limited", id, 0);
    `));
    onTestFinished(() => limiter.dispose());
    const notices: MemoryLimitNotice[] = [];
    await limiter.limit({ run: runNotices(notice => notices.push(notice)), pid: 1, startedAt: "a", limits: LIMITS });
    expect(notices).toHaveLength(10);
    expect(notices.map(notice => notice.kind === "reached" && notice.last)).toEqual([...Array(9).fill(false), true]);
    expect(describeMemoryLimitNotice(notices[0]!)).toBe("tool.exe (PID 1) reached the 300 MB memory limit for one process.");
  });

  it("counts the notices of one run across consecutive groups", async () => {
    const limiter = createWindowsMemoryLimiter(fakeHelper(`
      for (let index = 1; index <= 6; index++) send("reached", group, "process", index, "tool.exe");
      send("empty", group);
      send("limited", id, 0);
    `));
    onTestFinished(() => limiter.dispose());
    const notices: MemoryLimitNotice[] = [];
    const run = runNotices(notice => notices.push(notice));
    for (const pid of [1, 2]) {
      await limiter.limit({ run, pid, startedAt: "a", limits: LIMITS });
    }
    expect(notices.map(notice => notice.kind === "reached" && notice.last)).toEqual([...Array(9).fill(false), true]);
  });

  it("says nothing when the process has already ended", async () => {
    const limiter = createWindowsMemoryLimiter(fakeHelper(`send("failed", id, "gone", "no process");`));
    onTestFinished(() => limiter.dispose());
    const notify = vi.fn();
    await limiter.limit({ run: runNotices(notify), pid: 1, startedAt: "a", limits: LIMITS });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe.runIf(process.platform === "win32")("memory limit on real Windows processes", { timeout: 60_000 }, () => {
  let folder: string;
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "corpforge-memory-limit-"));
    await writeFile(join(folder, "hog.cjs"), HOG);
    await writeFile(join(folder, "cli.cjs"), CLI);
    await writeFile(join(folder, "cli.cmd"), `@"${process.execPath}" "%~dp0cli.cjs"\r\n`);
  });
  afterAll(async () => { await rm(folder, { recursive: true, force: true, maxRetries: 5 }); });

  function realLimiter() {
    const limiter = createWindowsMemoryLimiter();
    onTestFinished(() => limiter.dispose());
    return limiter;
  }
  async function startCli(commandFiles = 0) {
    const cli = commandFiles > 0
      ? start("cmd.exe", [...Array(commandFiles).fill(["/d", "/c", "cmd.exe"]).flat().slice(0, -1), join(folder, "cli.cmd")])
      : start(process.execPath, [join(folder, "cli.cjs")]);
    expect(await cli.nextLine()).toMatch(/^cli \d+$/);
    const runHog = async () => {
      cli.child.stdin.write("go\n");
      const [, pid, ...result] = (await cli.nextLine()).split(" ");
      return { pid: Number(pid), result: result.join(" ") };
    };
    return { ...cli, pid: cli.child.pid!, runHog };
  }

  it.each([["a direct process", 0], ["a CLI already running behind a .cmd file", 1], ["a CLI already running as a grandchild", 2]])(
    "fails only the runaway command of %s and reports it once", async (_name, commandFiles) => {
      const limiter = realLimiter();
      const cli = await startCli(commandFiles);
      const notices: MemoryLimitNotice[] = [];
      await limiter.limit({ run: runNotices(notice => notices.push(notice)), pid: cli.pid, startedAt: cli.startedAt, limits: LIMITS });
      const hog = await cli.runHog();
      expect(hog.result).toBe("failed");
      expect(cli.child.exitCode).toBeNull();
      await vi.waitFor(() => expect(notices).toEqual([
        { kind: "reached", scope: "process", pid: hog.pid, program: "node.exe", limitBytes: LIMITS.processBytes, last: false },
      ]));
    });

  it("limits the total of a run", async () => {
    const limiter = realLimiter();
    const cli = await startCli();
    const notices: MemoryLimitNotice[] = [];
    await limiter.limit({ run: runNotices(notice => notices.push(notice)), pid: cli.pid, startedAt: cli.startedAt, limits: { processBytes: 300 * MIB, runBytes: 280 * MIB } });
    expect((await cli.runHog()).result).toBe("failed");
    await vi.waitFor(() => expect(notices).toContainEqual(expect.objectContaining({ kind: "reached", scope: "run", limitBytes: 280 * MIB })));
  });

  it("gives the notices of a reused process to the current run", async () => {
    const limiter = realLimiter();
    const cli = await startCli();
    const first = vi.fn();
    const second = vi.fn();
    await limiter.limit({ run: runNotices(first), pid: cli.pid, startedAt: cli.startedAt, limits: LIMITS });
    await limiter.limit({ run: runNotices(second), pid: cli.pid, startedAt: cli.startedAt, limits: LIMITS });
    const hog = await cli.runHog();
    await vi.waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "reached", pid: hog.pid })));
    expect(first).not.toHaveBeenCalled();
  });

  it("keeps the agent and its limit when the helper dies, and watches again on the next run", async () => {
    const limiter = realLimiter();
    const cli = await startCli();
    const first = vi.fn();
    const second = vi.fn();
    await limiter.limit({ run: runNotices(first), pid: cli.pid, startedAt: cli.startedAt, limits: LIMITS });
    process.kill(limiter.helperPid()!);
    await vi.waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith({ kind: "watch_lost" }));
    expect((await cli.runHog()).result).toBe("failed");
    await limiter.limit({ run: runNotices(second), pid: cli.pid, startedAt: cli.startedAt, limits: LIMITS });
    const hog = await cli.runHog();
    expect(hog.result).toBe("failed");
    await vi.waitFor(() => expect(second).toHaveBeenCalledWith(expect.objectContaining({ kind: "reached", pid: hog.pid })));
  });

  it("says nothing about a process that ended but is still open", async () => {
    const limiter = realLimiter();
    const cli = await startCli();
    const notify = vi.fn();
    await limiter.limit({ run: runNotices(notify), pid: cli.pid, startedAt: cli.startedAt, limits: LIMITS });
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
    const ended = start(process.execPath, ["-e", ""]);
    pause();
    const limited = limiter.limit({ run: runNotices(notify), pid: ended.child.pid!, startedAt: ended.startedAt, limits: LIMITS });
    for (let turn = 0; turn < 10; turn++) await null;
    pause();
    await limited;
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not limit another child of this server that has the PID of an ended process", async () => {
    const limiter = realLimiter();
    const cli = await startCli();
    const notify = vi.fn();
    const startedAt = new Date(Date.parse(cli.startedAt) - 10_000).toISOString();
    await limiter.limit({ run: runNotices(notify), pid: cli.pid, startedAt, limits: LIMITS });
    expect((await cli.runHog()).result).toBe("reached 600");
    expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: "unavailable", reason: "Another process now uses the PID of the agent." });
  });

  it("does not limit a live process whose parent has ended", async () => {
    const cli = await startCli();
    const parent = start(process.execPath, ["-e", `
      const orphan = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
      orphan.unref();
      console.log(orphan.pid);
    `]);
    const orphan = Number(await parent.nextLine());
    onTestFinished(() => { process.kill(orphan); });
    await vi.waitFor(() => expect(parent.child.exitCode).toBe(0));
    const helper = start("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${HELPER_BOOTSTRAP}
      $type = [CorpForgeMemoryLimit]
      foreach ($root in ${cli.pid}, ${parent.child.pid}) {
        $group = [Activator]::CreateInstance($type.GetNestedType('Group', 'NonPublic'), $true)
        $group.ProcessLimit = [uint64]${LIMITS.processBytes}
        $group.JobLimit = [uint64]${LIMITS.runBytes}
        $outside = $type.GetMethod('JoinDescendants', [Reflection.BindingFlags]'NonPublic, Static').Invoke($null, @($group, [uint32]$root))
        [Console]::Out.WriteLine("jobs $($group.Jobs.Count) outside $outside")
      }`]);
    helper.child.stdin.end(`${HELPER_SOURCE}\n${HELPER_SOURCE_END}\n`);
    expect([await helper.nextLine(), await helper.nextLine(), await helper.nextLine()])
      .toEqual(["ready", expect.stringMatching(/^jobs [1-9]\d* outside 0$/), "jobs 0 outside 0"]);
    expect(process.kill(orphan, 0)).toBe(true);
  });

  it("does not touch a process that this server did not start", async () => {
    const limiter = realLimiter();
    const notify = vi.fn();
    await limiter.limit({ run: runNotices(notify), pid: process.ppid, startedAt: new Date().toISOString(), limits: LIMITS });
    expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: "unavailable", reason: "The process does not belong to this server." });
  });
});
