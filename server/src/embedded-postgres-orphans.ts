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
  const script = `
$ErrorActionPreference = 'Stop'
$exitTimes = @{${exitTimes.join(";")}}
$running = @(Get-CimInstance Win32_Process -Property Name, ProcessId, ParentProcessId, CreationDate, CommandLine)
$byId = @{}
foreach ($entry in $running) { $byId[[int]$entry.ProcessId] = $entry }
$orphans = @($running | Where-Object {
  $parentId = [int]$_.ParentProcessId
  $parent = $byId[$parentId]
  $_.Name -eq 'postgres.exe' -and $_.CreationDate -and $exitTimes.ContainsKey($parentId) -and
    ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -le $exitTimes[$parentId] -and
    $_.CommandLine -like '*--forkchild=*' -and
    -not ($parent -and $parent.CreationDate -le $_.CreationDate)
})
$opened = @()
$failures = @()
foreach ($orphan in $orphans) {
  $process = Get-Process -Id $orphan.ProcessId -ErrorAction SilentlyContinue
  if (-not $process) { continue }
  if ($null -eq $process.Handle) {
    if (-not $process.HasExited) { $failures += $orphan.ProcessId }
    continue
  }
  if ($process.HasExited -or $process.ProcessName -ne 'postgres') { continue }
  if ([Math]::Abs(($process.StartTime - $orphan.CreationDate).TotalMilliseconds) -ge 1) { continue }
  try { $process.Kill() } catch { }
  $opened += $process
}
$timer = [Diagnostics.Stopwatch]::StartNew()
foreach ($process in $opened) {
  if (-not $process.WaitForExit([int][Math]::Max(0, 5000 - $timer.ElapsedMilliseconds))) { $failures += $process.Id }
}
if ($failures.Count -gt 0) { throw "Orphaned PostgreSQL processes are still running: $($failures -join ', ')" }
@($opened | ForEach-Object { $_.Id }) -join ','
`;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 15_000, windowsHide: true },
  );
  return stdout.trim().split(",").filter(Boolean).map(Number);
}
