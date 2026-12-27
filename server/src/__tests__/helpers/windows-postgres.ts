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

export function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
