import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ExitedPostmaster = { pid: number; exitedAt: number };

export async function stopOrphanedPostgresChildren(postmasters: ExitedPostmaster[]): Promise<number[]> {
  if (process.platform !== "win32" || postmasters.length === 0) return [];
  const exitTimes = postmasters.map(({ pid, exitedAt }) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid PostgreSQL process id: ${pid}`);
    return `${pid}=${Math.ceil(exitedAt)}`;
  });
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$exitTimes = @{${exitTimes.join(";")}}`,
    "$children = @(Get-CimInstance Win32_Process -Filter \"Name = 'postgres.exe'\" | Where-Object { $_.CreationDate -and $exitTimes.ContainsKey([int]$_.ParentProcessId) -and ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -le $exitTimes[[int]$_.ParentProcessId] } | ForEach-Object { $_.ProcessId })",
    "if ($children.Count -gt 0) { Stop-Process -Id $children -Force -ErrorAction SilentlyContinue; Wait-Process -Id $children -Timeout 5 -ErrorAction SilentlyContinue; if (Get-Process -Id $children -ErrorAction SilentlyContinue) { throw 'Orphaned PostgreSQL processes are still running' } }",
    "$children -join ','",
  ].join("; ");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 15_000, windowsHide: true },
  );
  return stdout.trim().split(",").filter(Boolean).map(Number);
}
