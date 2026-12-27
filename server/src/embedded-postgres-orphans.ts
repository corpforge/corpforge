import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DATA_DIR_VARIABLE = "CORPFORGE_ORPHAN_DATA_DIR";

export type ExitedPostmaster = { pid: number; exitedAt: number };

const listOrphans = `
$ErrorActionPreference = 'Stop'
$running = @(Get-CimInstance Win32_Process -Property Name, ProcessId, ParentProcessId, CreationDate, CommandLine)
$byId = @{}
foreach ($entry in $running) { $byId[[int]$entry.ProcessId] = $entry }
$orphans = @($running | Where-Object {
  $parent = $byId[[int]$_.ParentProcessId]
  $_.Name -eq 'postgres.exe' -and $_.CreationDate -and $_.CommandLine -like '*--forkchild=*' -and
    -not ($parent -and $parent.CreationDate -le $_.CreationDate)
})
`;

const keepOrphansInDirectory = `
if ($orphans.Count -gt 0) {
  if ([IntPtr]::Size -ne 8) { throw 'Reading a process directory needs 64-bit PowerShell' }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ProcessDirectory {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr[] info, int size, IntPtr length);
  static byte[] Read(IntPtr process, long address, int size) {
    var buffer = new byte[size];
    IntPtr read;
    return ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(size), out read) && read.ToInt64() == size ? buffer : null;
  }
  public static string Get(int pid) {
    var process = OpenProcess(0x410, false, pid);
    if (process == IntPtr.Zero) return null;
    try {
      var info = new IntPtr[6];
      if (NtQueryInformationProcess(process, 0, info, 48, IntPtr.Zero) != 0) return null;
      var parameters = Read(process, info[1].ToInt64() + 0x20, 8);
      if (parameters == null) return null;
      var directory = Read(process, BitConverter.ToInt64(parameters, 0) + 0x38, 16);
      if (directory == null) return null;
      var text = Read(process, BitConverter.ToInt64(directory, 8), BitConverter.ToUInt16(directory, 0));
      return text == null ? null : Encoding.Unicode.GetString(text);
    } finally { CloseHandle(process); }
  }
}
'@
  $dataDir = $env:${DATA_DIR_VARIABLE}.TrimEnd('\\')
  $orphans = @($orphans | Where-Object {
    $directory = [ProcessDirectory]::Get($_.ProcessId)
    $directory -and $directory.TrimEnd('\\') -eq $dataDir
  })
}
`;

const stopListedOrphans = `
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

async function runOrphanCleanup(keepOwnOrphans: string, env: NodeJS.ProcessEnv = process.env): Promise<number[]> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", listOrphans + keepOwnOrphans + stopListedOrphans],
    { env, timeout: 15_000, windowsHide: true },
  );
  return stdout.trim().split(",").filter(Boolean).map(Number);
}

export async function stopOrphanedPostgresChildren(postmasters: ExitedPostmaster[]): Promise<number[]> {
  if (process.platform !== "win32" || postmasters.length === 0) return [];
  const exitTimes = postmasters.map(({ pid, exitedAt }) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid PostgreSQL process id: ${pid}`);
    return `${pid}=${Math.ceil(exitedAt)}`;
  });
  return runOrphanCleanup(`
$exitTimes = @{${exitTimes.join(";")}}
$orphans = @($orphans | Where-Object {
  $parentId = [int]$_.ParentProcessId
  $exitTimes.ContainsKey($parentId) -and
    ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -le $exitTimes[$parentId]
})
`);
}

export async function stopOrphanedPostgresChildrenInDirectory(dataDir: string): Promise<number[]> {
  if (process.platform !== "win32") return [];
  return runOrphanCleanup(keepOrphansInDirectory, { ...process.env, [DATA_DIR_VARIABLE]: path.resolve(dataDir) });
}
