import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const EXIT_CHECK_INTERVAL_MS = 250;
const KILL_CONFIRM_MS = 2_000;
const PROCESS_ROW_PATTERN = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/;

type ProcessRow = { pid: number; ppid: number; pgid: number; startedAt: string };

function run(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

async function listLiveProcesses(): Promise<Map<number, ProcessRow> | null> {
  const output = await run("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="]);
  if (output === null) return null;
  const rows = new Map<number, ProcessRow>();
  for (const line of output.split("\n")) {
    const match = PROCESS_ROW_PATTERN.exec(line);
    if (!match || match[4].startsWith("Z")) continue;
    const pid = Number(match[1]);
    rows.set(pid, { pid, ppid: Number(match[2]), pgid: Number(match[3]), startedAt: match[5] });
  }
  return rows;
}

function refreshTree(rootPid: number, tree: Map<number, string>, rows: Map<number, ProcessRow>) {
  for (const [pid, startedAt] of tree) {
    if (rows.get(pid)?.startedAt !== startedAt) tree.delete(pid);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows.values()) {
      if (tree.has(row.pid) || row.pid === process.pid) continue;
      if (row.pgid !== rootPid && !tree.has(row.ppid)) continue;
      tree.set(row.pid, row.startedAt);
      grew = true;
    }
  }
}

function signalProcess(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch {
    return;
  }
}

async function waitForTreeExit(rootPid: number, tree: Map<number, string>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await listLiveProcesses();
    if (rows) {
      refreshTree(rootPid, tree, rows);
      if (tree.size === 0) return true;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    await delay(Math.min(EXIT_CHECK_INTERVAL_MS, remainingMs));
  }
}

export async function stopLocalProcessTree(rootPid: number, graceMs = 5_000): Promise<boolean> {
  if (process.platform === "win32") {
    return (await run("taskkill", ["/pid", String(rootPid), "/t", "/f"])) !== null;
  }
  const rows = await listLiveProcesses();
  if (!rows) {
    signalProcess(-rootPid, "SIGTERM");
    signalProcess(rootPid, "SIGTERM");
    await delay(graceMs);
    signalProcess(-rootPid, "SIGKILL");
    signalProcess(rootPid, "SIGKILL");
    return false;
  }
  const tree = new Map<number, string>();
  const root = rows.get(rootPid);
  if (root) tree.set(rootPid, root.startedAt);
  refreshTree(rootPid, tree, rows);
  if (tree.size === 0) return false;
  for (const pid of tree.keys()) signalProcess(pid, "SIGTERM");
  if (await waitForTreeExit(rootPid, tree, graceMs)) return true;
  for (const pid of tree.keys()) signalProcess(pid, "SIGKILL");
  return waitForTreeExit(rootPid, tree, KILL_CONFIRM_MS);
}
