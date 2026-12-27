import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { heartbeatRuns } from "@corpforge/db";
import type { AdapterExecutionContext } from "../../adapters/index.js";
import { logger } from "../../middleware/logger.js";
import type { createHeartbeatLifecycle } from "./run-lifecycle.js";
import { appendTaskMarkdownNote } from "./task-markdown.js";
import { HELPER_BOOTSTRAP, HELPER_SOURCE, HELPER_SOURCE_END } from "./windows-memory-limit-helper.js";

const MIB = 2 ** 20;
const GIB = 2 ** 30;
const MAX_NOTICES_PER_RUN = 10;
const SPAWN_WAIT_MS = 5_000;
const CREATION_TOLERANCE_MS = 1_000;
const HELPER_START_TIMEOUT_MS = 60_000;
const HELPER_RETRY_MS = 10 * 60_000;

export const WINDOWS_MEMORY_LIMIT_ENV = "CORPFORGE_WINDOWS_MEMORY_LIMIT_MB";

export type MemoryLimits = { processBytes: number; runBytes: number };

export type MemoryLimitNotice =
  | { kind: "reached"; scope: "process" | "run"; pid: number; program: string | null; limitBytes: number; last: boolean }
  | { kind: "unavailable"; reason: string }
  | { kind: "incomplete"; outsideProcesses: number }
  | { kind: "watch_lost" };

type Notify = (notice: MemoryLimitNotice) => void;
type Outcome = { state: "limited"; outside: number } | { state: "gone" } | { state: "failed"; reason: string };
type RunNotices = { notify: Notify; reached: number };
type Group = MemoryLimits & { id: number; run: RunNotices; roots: Set<string> };
type Helper = {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  pending: Map<number, (outcome: Outcome) => void>;
};

function defaultMemoryLimits(totalBytes: number): MemoryLimits {
  return {
    processBytes: Math.max(4 * GIB, Math.floor(totalBytes / 2)),
    runBytes: Math.max(6 * GIB, Math.floor(totalBytes * 0.75)),
  };
}

export function resolveMemoryLimits(configured: string | undefined, totalBytes = totalmem()): MemoryLimits | null {
  const defaults = defaultMemoryLimits(totalBytes);
  const value = configured?.trim().toLowerCase();
  if (!value) return defaults;
  if (value === "off") return null;
  const match = /^(\d{1,9})(?:\s*,\s*(\d{1,9}))?$/.exec(value);
  const processBytes = Number(match?.[1] ?? 0) * MIB;
  const runBytes = match?.[2] === undefined ? Math.max(defaults.runBytes, processBytes) : Number(match[2]) * MIB;
  if (processBytes > 0 && runBytes >= processBytes) return { processBytes, runBytes };
  logger.warn({ variable: WINDOWS_MEMORY_LIMIT_ENV }, "invalid agent memory limit; using the default");
  return defaults;
}

function launchHelper(): ChildProcessWithoutNullStreams {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const env = Object.fromEntries(["SystemRoot", "windir", "TEMP", "TMP", "PATH", "USERPROFILE", "LOCALAPPDATA"]
    .flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  return spawn(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", HELPER_BOOTSTRAP],
    { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
}

function unref(child: ChildProcess) {
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as { unref?: () => void } | null)?.unref?.();
}

export function createWindowsMemoryLimiter(launch: () => ChildProcessWithoutNullStreams = launchHelper) {
  const groups = new Map<number, Group>();
  let helper: Helper | null = null;
  let blocked: { until: number; reason: string } | null = null;
  let lastId = 0;
  let helperRestarts = 0;

  function receive(current: Helper, line: string, onReady: () => void) {
    const [type, id, ...fields] = line.split("\t");
    if (type === "ready") return onReady();
    if (type === "limited" || type === "failed") {
      const settle = current.pending.get(Number(id));
      current.pending.delete(Number(id));
      settle?.(type === "limited" ? { state: "limited", outside: Number(fields[0]) }
        : fields[0] === "gone" ? { state: "gone" } : { state: "failed", reason: fields[1] || "unknown error" });
      return;
    }
    const group = groups.get(Number(id));
    if (!group) return;
    if (type === "empty") {
      groups.delete(group.id);
    } else if (type === "reached" && group.run.reached < MAX_NOTICES_PER_RUN) {
      const scope = fields[0] === "process" ? "process" : "run";
      group.run.reached += 1;
      group.run.notify({
        kind: "reached", scope, pid: Number(fields[1]), program: fields[2] || null,
        limitBytes: scope === "process" ? group.processBytes : group.runBytes,
        last: group.run.reached === MAX_NOTICES_PER_RUN,
      });
    }
  }

  function start(): Helper {
    const child = launch();
    let isReady = false;
    let stderr = "";
    let onReady!: () => void;
    let onFailed!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { onReady = resolve; onFailed = reject; });
    ready.catch(() => undefined);
    const current: Helper = { child, ready, pending: new Map() };
    const startTimer = setTimeout(() => { stderr ||= "PowerShell did not start in time"; child.kill(); end(); }, HELPER_START_TIMEOUT_MS);
    startTimer.unref();
    const end = () => {
      if (helper !== current) return;
      helper = null;
      clearTimeout(startTimer);
      const reason = stderr.trim().split(/\r?\n/)[0]?.slice(0, 300) || "PowerShell stopped";
      if (!isReady) blocked = { until: Date.now() + HELPER_RETRY_MS, reason };
      onFailed(new Error(reason));
      const watched = [...groups.values()];
      groups.clear();
      for (const settle of current.pending.values()) settle({ state: "failed", reason });
      if (isReady) {
        helperRestarts += 1;
        for (const group of watched) group.run.notify({ kind: "watch_lost" });
      }
    };
    child.on("error", error => { stderr ||= error.message; end(); });
    child.on("exit", end);
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", () => undefined);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(0, 4_000); });
    createInterface({ input: child.stdout }).on("error", () => undefined).on("line", line => receive(current, line, () => {
      isReady = true;
      clearTimeout(startTimer);
      onReady();
    }));
    child.stdin.write(`${HELPER_SOURCE}\n${HELPER_SOURCE_END}\n`);
    unref(child);
    return current;
  }

  async function request(group: Group, pid: number, startedAt: string): Promise<Outcome> {
    if (!helper && blocked && blocked.until > Date.now()) return { state: "failed", reason: blocked.reason };
    try {
      helper ??= start();
      const current = helper;
      await current.ready;
      if (helper !== current) return { state: "failed", reason: "PowerShell stopped" };
      const id = ++lastId;
      const belowOrphanedLimit = helperRestarts * MIB;
      return await new Promise<Outcome>(resolve => {
        current.pending.set(id, resolve);
        current.child.stdin.write(`${[id, group.id, pid, group.processBytes - belowOrphanedLimit, group.runBytes - belowOrphanedLimit, process.pid, Date.parse(startedAt) + CREATION_TOLERANCE_MS].join("\t")}\n`);
      });
    } catch (error) {
      return { state: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    async limit(input: { run: RunNotices; pid: number; startedAt: string; limits: MemoryLimits }) {
      const root = `${input.pid}:${input.startedAt}`;
      const reused = [...groups.values()].find(group => group.roots.has(root));
      if (reused) {
        reused.run = input.run;
        return;
      }
      const group = [...groups.values()].find(candidate => candidate.run === input.run)
        ?? { ...input.limits, id: ++lastId, run: input.run, roots: new Set<string>() };
      group.roots.add(root);
      groups.set(group.id, group);
      const applied = request(group, input.pid, input.startedAt).then(outcome => {
        if (outcome.state === "limited") {
          if (outcome.outside > 0) group.run.notify({ kind: "incomplete", outsideProcesses: outcome.outside });
          return;
        }
        group.roots.delete(root);
        if (group.roots.size === 0) groups.delete(group.id);
        if (outcome.state === "failed") group.run.notify({ kind: "unavailable", reason: outcome.reason });
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([applied, new Promise<void>(resolve => { timer = setTimeout(resolve, SPAWN_WAIT_MS); })]);
      clearTimeout(timer);
    },
    helperPid: () => helper?.child.pid ?? null,
    async dispose() {
      const current = helper;
      if (!current) return;
      groups.clear();
      const exited = new Promise<void>(resolve => current.child.once("exit", () => resolve()));
      current.child.ref();
      current.child.stdin.end();
      await exited;
    },
  };
}

const limiter = createWindowsMemoryLimiter();

const formatBytes = (bytes: number) => bytes < GIB ? `${Math.round(bytes / MIB)} MB` : `${(bytes / GIB).toFixed(1)} GB`;

function limitsForTarget(target: AdapterExecutionContext["executionTarget"]): MemoryLimits | null {
  if (process.platform !== "win32" || target?.kind === "remote") return null;
  return resolveMemoryLimits(process.env[WINDOWS_MEMORY_LIMIT_ENV]);
}

export function appendMemoryLimitNote(context: Record<string, unknown>, target: AdapterExecutionContext["executionTarget"]) {
  const limits = limitsForTarget(target);
  if (!limits) return;
  appendTaskMarkdownNote(context,
    `Memory limit configured on this computer: ${formatBytes(limits.processBytes)} for one process and ${formatBytes(limits.runBytes)} for the processes of a run. ` +
    "If a command fails because it has no more memory, do not repeat it unchanged: reduce its memory use or split the work.");
}

export function describeMemoryLimitNotice(notice: MemoryLimitNotice): string {
  switch (notice.kind) {
    case "reached": {
      const program = `${notice.program ?? "A process"} (PID ${notice.pid})`;
      const limit = formatBytes(notice.limitBytes);
      return (notice.scope === "process"
        ? `${program} reached the ${limit} memory limit for one process.`
        : `${program} could not get more memory because this run reached its ${limit} limit.`)
        + (notice.last ? " More memory notices for this run are not recorded." : "");
    }
    case "unavailable":
      return `CorpForge could not limit the memory of this run's commands: ${notice.reason}`;
    case "incomplete":
      return `CorpForge could not limit the memory of ${notice.outsideProcesses} processes of this run.`;
    case "watch_lost":
      return "The memory limit of this run still applies, but CorpForge can no longer report when a command reaches it.";
  }
}

export function createRunMemoryLimit(input: {
  run: typeof heartbeatRuns.$inferSelect;
  target: AdapterExecutionContext["executionTarget"];
  appendRunEvent: ReturnType<typeof createHeartbeatLifecycle>["appendRunEvent"];
}): (process: { pid: number; startedAt: string }) => Promise<void> {
  const { run, appendRunEvent } = input;
  const notices: RunNotices = {
    reached: 0,
    notify: notice => {
      void Promise.resolve().then(() => appendRunEvent(run, {
        eventType: "lifecycle", stream: "system", level: "warn",
        message: describeMemoryLimitNotice(notice),
        payload: { reason: "windows_memory_limit", ...notice },
      })).catch(err => logger.warn({ err, runId: run.id }, "failed to record a memory limit notice"));
    },
  };
  return async ({ pid, startedAt }) => {
    const limits = limitsForTarget(input.target);
    if (limits) await limiter.limit({ run: notices, pid, startedAt, limits });
  };
}
