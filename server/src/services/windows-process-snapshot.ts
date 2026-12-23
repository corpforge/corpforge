import { execFile } from "node:child_process";

export type WindowsProcess = { parentPid: number; startedAt: Date | null };
type SnapshotCommandRunner = (command: string, args: string[]) => Promise<string>;

const SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { $started = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }; [pscustomobject]@{ pid = $_.ProcessId; parentPid = $_.ParentProcessId; startedAt = $started } })",
  "ConvertTo-Json -Compress -InputObject $rows",
].join("; ");

function runSnapshotCommand(command: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", timeout: 10_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

export async function readWindowsProcessTable(
  runCommand: SnapshotCommandRunner = runSnapshotCommand,
): Promise<ReadonlyMap<number, WindowsProcess>> {
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SNAPSHOT_SCRIPT];
  const stdout = await runCommand("powershell.exe", args).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return runCommand("pwsh.exe", args);
  });
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("Windows process snapshot is not a list");
  const snapshot = new Map<number, WindowsProcess>();
  for (const row of rows as Array<{ pid?: unknown; parentPid?: unknown; startedAt?: unknown } | null>) {
    if (typeof row?.pid !== "number" || typeof row.parentPid !== "number") throw new Error("Windows process snapshot has an invalid row");
    const startedAt = typeof row.startedAt === "string" ? new Date(row.startedAt) : null;
    snapshot.set(row.pid, { parentPid: row.parentPid,
      startedAt: startedAt && Number.isFinite(startedAt.getTime()) ? startedAt : null });
  }
  if (!snapshot.has(process.pid)) throw new Error("Windows process snapshot is incomplete");
  return snapshot;
}

export async function readWindowsProcessSnapshot(
  runCommand?: SnapshotCommandRunner,
): Promise<ReadonlyMap<number, Date | null>> {
  const table = await readWindowsProcessTable(runCommand);
  return new Map([...table].map(([pid, row]) => [pid, row.startedAt]));
}
