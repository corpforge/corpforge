import { execFile } from "node:child_process";
import { promisify } from "node:util";

async function runPowerShell(script: string) {
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`],
    { windowsHide: true },
  );
  return stdout.trim();
}

export async function postgresChildPid(postmasterPid: number, kind: string) {
  const pid = Number(await runPowerShell(
    `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${postmasterPid} AND Name='postgres.exe'" | ` +
      `Where-Object { $_.CommandLine -like '*--forkchild=*${kind}*' } | Select-Object -First 1).ProcessId`,
  ));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`PostgreSQL ${postmasterPid} has no ${kind} process`);
  return pid;
}

export async function suspendProcess(pid: number) {
  await runPowerShell([
    "$native = Add-Type -PassThru -Namespace Test -Name Native -MemberDefinition '[DllImport(\"ntdll.dll\")] public static extern int NtSuspendProcess(IntPtr handle);'",
    `if ($native::NtSuspendProcess((Get-Process -Id ${pid}).Handle) -ne 0) { throw 'Could not suspend the process' }`,
  ].join("; "));
}

export async function denyMemoryReads(pid: number) {
  await runPowerShell([
    "$native = Add-Type -PassThru -Namespace Test -Name Security -MemberDefinition '" +
      '[DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid); ' +
      '[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle); ' +
      '[DllImport("advapi32.dll")] public static extern bool SetKernelObjectSecurity(IntPtr handle, int information, byte[] descriptor);' + "'",
    "$security = New-Object Security.AccessControl.RawSecurityDescriptor 'D:(D;;0x10;;;WD)(A;;GA;;;WD)'",
    "$descriptor = New-Object byte[] $security.BinaryLength",
    "$security.GetBinaryForm($descriptor, 0)",
    `$handle = $native::OpenProcess(0x40000, $false, ${pid})`,
    "$denied = $native::SetKernelObjectSecurity($handle, 4, $descriptor)",
    "[void]$native::CloseHandle($handle)",
    "if (-not $denied) { throw 'Could not deny memory reads' }",
  ].join("; "));
}

export function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
