import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const EXIT_CHECK_INTERVAL_MS = 250;
const KILL_CONFIRM_MS = 2_000;
const PROCESS_ROW_PATTERN = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/;

export type ProcessRow = { pid: number; ppid: number; pgid: number; startedAt: string };
export type LocalProcessIdentity = { pid: number; startedAt: string };
export type StopProcessOutcome = "stopped" | "unconfirmed" | "identity_changed";

export type PosixProcessTable = {
  list: () => Promise<ProcessRow[] | null>;
  startedAt: (pid: number) => Promise<string | null>;
  signal: (pid: number, signal: NodeJS.Signals) => void;
};

function run(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

export function parseLinuxProcessStat(stat: string): ProcessRow | null {
  const pid = Number.parseInt(stat, 10);
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  const [state, ppid, pgid] = fields;
  const startedAt = fields[19];
  if (!Number.isSafeInteger(pid) || !startedAt || state === "Z" || state === "X") return null;
  return { pid, ppid: Number(ppid), pgid: Number(pgid), startedAt };
}

async function readLinuxProcess(pid: string | number): Promise<ProcessRow | null> {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
  return stat === null ? null : parseLinuxProcessStat(stat);
}

async function listLinuxProcesses(): Promise<ProcessRow[] | null> {
  const entries = await fs.readdir("/proc").catch(() => null);
  if (!entries) return null;
  const rows = await Promise.all(entries.filter((entry) => /^\d+$/.test(entry)).map(readLinuxProcess));
  return rows.filter((row) => row !== null);
}

async function listPsProcesses(selection: string[]): Promise<ProcessRow[] | null> {
  const output = await run("ps", [...selection, "-o", "pid=,ppid=,pgid=,stat=,lstart="]);
  if (output === null) return null;
  return output.split("\n").flatMap((line) => {
    const match = PROCESS_ROW_PATTERN.exec(line);
    if (!match || match[4].startsWith("Z")) return [];
    return [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), startedAt: match[5] }];
  });
}

const hostProcessTable: PosixProcessTable = {
  list: () => process.platform === "linux" ? listLinuxProcesses() : listPsProcesses(["-A"]),
  startedAt: async (pid) => {
    const row = process.platform === "linux"
      ? await readLinuxProcess(pid)
      : (await listPsProcesses(["-p", String(pid)]))?.[0];
    return row?.startedAt ?? null;
  },
  signal: (pid, signal) => {
    try {
      process.kill(pid, signal);
    } catch {
      return;
    }
  },
};

export async function readLocalProcessStartedAt(pid: number): Promise<string | null> {
  if (process.platform !== "win32") return hostProcessTable.startedAt(pid);
  const output = await run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
  ]);
  return output?.trim() || null;
}

export async function stopPosixProcessTree(
  root: LocalProcessIdentity,
  graceMs: number,
  table: PosixProcessTable,
): Promise<StopProcessOutcome> {
  const tree = new Map<number, string>();
  let leadsGroup = false;

  const refresh = (rows: ProcessRow[]) => {
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    for (const [pid, startedAt] of tree) {
      if (byPid.get(pid)?.startedAt !== startedAt) tree.delete(pid);
    }
    const rootRow = byPid.get(root.pid);
    const ownsGroup = leadsGroup && (!rootRow || rootRow.startedAt === root.startedAt);
    for (let grew = true; grew;) {
      grew = false;
      for (const row of rows) {
        if (tree.has(row.pid) || row.pid === process.pid) continue;
        if (!(ownsGroup && row.pgid === root.pid) && !tree.has(row.ppid)) continue;
        tree.set(row.pid, row.startedAt);
        grew = true;
      }
    }
  };

  const signalTree = async (signal: NodeJS.Signals) => {
    for (const [pid, startedAt] of tree) {
      if (await table.startedAt(pid) === startedAt) table.signal(pid, signal);
    }
  };

  const waitForExit = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const rows = await table.list();
      if (rows) {
        refresh(rows);
        if (tree.size === 0) return true;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return false;
      await delay(Math.min(EXIT_CHECK_INTERVAL_MS, remainingMs));
    }
  };

  const rows = await table.list();
  if (!rows) return "unconfirmed";
  const rootRow = rows.find((row) => row.pid === root.pid);
  if (rootRow?.startedAt !== root.startedAt) return "identity_changed";
  leadsGroup = rootRow.pgid === root.pid;
  tree.set(root.pid, root.startedAt);
  refresh(rows);
  await signalTree("SIGTERM");
  if (await waitForExit(graceMs)) return "stopped";
  await signalTree("SIGKILL");
  return await waitForExit(KILL_CONFIRM_MS) ? "stopped" : "unconfirmed";
}

export async function stopLocalProcessTree(root: LocalProcessIdentity, graceMs = 5_000): Promise<StopProcessOutcome> {
  if (process.platform !== "win32") return stopPosixProcessTree(root, graceMs, hostProcessTable);
  if (await readLocalProcessStartedAt(root.pid) !== root.startedAt) return "identity_changed";
  return (await run("taskkill", ["/pid", String(root.pid), "/t", "/f"])) === null ? "unconfirmed" : "stopped";
}
