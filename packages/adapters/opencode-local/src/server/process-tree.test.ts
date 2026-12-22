import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseLinuxProcessStat,
  readLocalProcessStartedAt,
  stopLocalProcessTree,
  stopPosixProcessTree,
  type ProcessRow,
} from "./process-tree.js";

const STUBBORN_CHILD = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log(process.pid);';
const PARENT = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(STUBBORN_CHILD)}], { stdio: "inherit" }); setInterval(() => {}, 1000);`;

describe("stopLocalProcessTree", () => {
  let parent: ChildProcess | null = null;
  let childPid: number | null = null;

  afterEach(() => {
    for (const pid of [parent?.pid, childPid]) {
      if (!pid) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        continue;
      }
    }
    parent = null;
    childPid = null;
  });

  const startTree = async (detached: boolean) => {
    const running = spawn(process.execPath, ["-e", PARENT], { detached, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    parent = running;
    const [output] = await once(running.stdout!, "data");
    childPid = Number(String(output).trim());
    expect(childPid).toBeGreaterThan(0);
    const startedAt = await readLocalProcessStartedAt(running.pid!);
    expect(startedAt).toBeTruthy();
    return { running, identity: { pid: running.pid!, startedAt: startedAt! } };
  };

  it.each([
    ["does not lead a process group", false],
    ["leads a process group", true],
  ])("stops a command that %s and its child that ignores SIGTERM", async (_name, detached) => {
    const { running, identity } = await startTree(detached);
    const treeClosed = once(running, "close");

    expect(await stopLocalProcessTree(identity, 500)).toBe("stopped");
    await treeClosed;
    expect(running.exitCode !== null || running.signalCode !== null).toBe(true);
  }, 30_000);

  it("leaves a process alone when it is not the one that was identified", async () => {
    const { running, identity } = await startTree(true);

    expect(await stopLocalProcessTree({ ...identity, startedAt: "another start" }, 500)).toBe("identity_changed");
    expect(running.exitCode).toBeNull();
    expect(running.signalCode).toBeNull();
    expect(() => process.kill(childPid!, 0)).not.toThrow();
  }, 30_000);
});

describe("stopPosixProcessTree", () => {
  const createTable = (initial: ProcessRow[]) => {
    const processes = new Map(initial.map((row) => [row.pid, row]));
    const signal = vi.fn((pid: number, _signal: NodeJS.Signals) => {
      processes.delete(pid);
    });
    return {
      processes,
      signal,
      list: vi.fn(async (): Promise<ProcessRow[] | null> => [...processes.values()]),
      startedAt: vi.fn(async (pid: number) => processes.get(pid)?.startedAt ?? null),
    };
  };
  const root = { pid: 900_001, startedAt: "100" };
  const shell = { ...root, ppid: 1, pgid: 900_001 };
  const server = { pid: 900_002, ppid: 900_001, pgid: 900_001, startedAt: "101" };

  it("does not signal anything when the PID was reused before the stop", async () => {
    const table = createTable([{ ...shell, startedAt: "999" }, server]);
    expect(await stopPosixProcessTree(root, 0, table)).toBe("identity_changed");
    expect(table.signal).not.toHaveBeenCalled();
  });

  it("does not signal a PID that was reused between the listing and the signal", async () => {
    const table = createTable([shell, server]);
    table.list.mockImplementationOnce(async () => {
      const rows = [...table.processes.values()];
      table.processes.set(server.pid, { pid: server.pid, ppid: 1, pgid: server.pid, startedAt: "999" });
      return rows;
    });
    expect(await stopPosixProcessTree(root, 0, table)).toBe("stopped");
    expect(table.signal.mock.calls).toEqual([[root.pid, "SIGTERM"]]);
    expect(table.processes.has(server.pid)).toBe(true);
  });

  it("does not adopt the group of a process that reuses the PID after the command exits", async () => {
    const table = createTable([shell]);
    table.signal.mockImplementationOnce(() => {
      table.processes.set(root.pid, { ...shell, startedAt: "999" });
      table.processes.set(900_003, { pid: 900_003, ppid: root.pid, pgid: root.pid, startedAt: "999" });
    });
    expect(await stopPosixProcessTree(root, 0, table)).toBe("stopped");
    expect(table.signal.mock.calls).toEqual([[root.pid, "SIGTERM"]]);
  });

  it("kills a child that outlives its shell and ignores SIGTERM", async () => {
    const table = createTable([shell, server]);
    table.signal.mockImplementation((pid, signal) => {
      if (pid === root.pid || signal === "SIGKILL") table.processes.delete(pid);
      else table.processes.set(pid, { ...server, ppid: 1 });
    });
    expect(await stopPosixProcessTree(root, 0, table)).toBe("stopped");
    expect(table.signal.mock.calls).toEqual([
      [root.pid, "SIGTERM"],
      [server.pid, "SIGTERM"],
      [server.pid, "SIGKILL"],
    ]);
  });

  it("reports an unconfirmed stop when the process table is not available", async () => {
    const table = createTable([shell]);
    table.list.mockResolvedValue(null);
    expect(await stopPosixProcessTree(root, 0, table)).toBe("unconfirmed");
    expect(table.signal).not.toHaveBeenCalled();
  });
});

describe("parseLinuxProcessStat", () => {
  const stat = (state: string) => `42 (odd) name)) ${state} 7 40 40 0 -1 4194304 1 0 0 0 1 2 0 0 20 0 1 0 987654 1000 20`;

  it("reads the parent, group and start time of a command whose name has parentheses", () => {
    expect(parseLinuxProcessStat(stat("S"))).toEqual({ pid: 42, ppid: 7, pgid: 40, startedAt: "987654" });
  });

  it("does not count a zombie as a live process", () => {
    expect(parseLinuxProcessStat(stat("Z"))).toBeNull();
  });
});
