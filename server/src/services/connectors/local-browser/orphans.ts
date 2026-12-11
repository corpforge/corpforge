import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveCorpforgeInstanceRoot } from "../../../home-paths.js";
import {
  createLocalServiceKey, isPidAlive, listLocalServiceRegistryRecords, removeLocalServiceRegistryRecord,
  terminateLocalService, writeLocalServiceRegistryRecord,
} from "../../local-service-supervisor.js";

const execFileAsync = promisify(execFile);

/** Registry kind for browsers started by Local Browser; other supervisors filter it out. */
export const LOCAL_BROWSER_PROFILE_KIND = "local-browser";
const COMMAND = "chrome --remote-debugging-pipe";

export interface LocalBrowserProcessRecord {
  record(input: { runId: string; companyId: string; pid: number }): Promise<string>;
  forget(serviceKey: string): Promise<void>;
}

/**
 * Records each started browser in the instance's file-backed service registry,
 * so a browser left behind by a crashed server can be stopped at the next start.
 */
export const localBrowserProcessRecord: LocalBrowserProcessRecord = {
  async record({ runId, companyId, pid }) {
    const now = new Date().toISOString();
    const serviceKey = createLocalServiceKey({
      profileKind: LOCAL_BROWSER_PROFILE_KIND, serviceName: "chrome", cwd: resolveCorpforgeInstanceRoot(),
      command: COMMAND, envFingerprint: "none", port: null, scope: { runId, pid },
    });
    await writeLocalServiceRegistryRecord({
      version: 1, serviceKey, profileKind: LOCAL_BROWSER_PROFILE_KIND, serviceName: "chrome", command: COMMAND,
      cwd: resolveCorpforgeInstanceRoot(), envFingerprint: "none", port: null, url: null, pid, processGroupId: null,
      provider: "local_process", runtimeServiceId: null, reuseKey: null, startedAt: now, lastSeenAt: now,
      metadata: { runId, companyId },
    });
    return serviceKey;
  },
  forget: (serviceKey) => removeLocalServiceRegistryRecord(serviceKey),
};

async function processCommandLine(pid: number): Promise<string | null> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue).CommandLine`],
      { timeout: 10_000, windowsHide: true });
      return stdout.trim() || null;
    }
    const { stdout } = await execFileAsync("ps", ["-o", "command=", "-p", String(pid)], { timeout: 10_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * True only for a Chrome that Playwright started: it talks over a pipe and uses
 * a throwaway Playwright profile. A reused process id never matches both.
 */
export function isPlaywrightChromeCommandLine(commandLine: string): boolean {
  if (!commandLine.includes("--remote-debugging-pipe")) return false;
  // Fresh profiles are Playwright temporary folders; saved profiles live in
  // this instance's local-browser/profiles folder.
  return commandLine.includes("playwright_chromiumdev_profile")
    || /local-browser[\\/]profiles[\\/][0-9a-f-]{36}/i.test(commandLine);
}

/**
 * Stops browsers recorded by an earlier server process and clears their
 * records. Runs once at startup; a browser is only stopped when its command
 * line proves it is still the one CorpForge started.
 */
export async function reapOrphanedLocalBrowsers(deps: {
  list?: typeof listLocalServiceRegistryRecords;
  remove?: typeof removeLocalServiceRegistryRecord;
  alive?: (pid: number) => boolean;
  commandLine?: (pid: number) => Promise<string | null>;
  terminate?: typeof terminateLocalService;
} = {}): Promise<{ stopped: number; cleared: number }> {
  const list = deps.list ?? listLocalServiceRegistryRecords;
  const remove = deps.remove ?? removeLocalServiceRegistryRecord;
  const alive = deps.alive ?? isPidAlive;
  const commandLine = deps.commandLine ?? processCommandLine;
  const terminate = deps.terminate ?? terminateLocalService;
  let stopped = 0;
  let cleared = 0;
  for (const record of await list({ profileKind: LOCAL_BROWSER_PROFILE_KIND })) {
    if (alive(record.pid)) {
      const line = await commandLine(record.pid);
      if (line && isPlaywrightChromeCommandLine(line)) {
        try {
          await terminate({ pid: record.pid, processGroupId: null });
          stopped += 1;
        } catch {
          // Keep the record so the next start retries this browser.
          continue;
        }
      }
    }
    await remove(record.serviceKey);
    cleared += 1;
  }
  return { stopped, cleared };
}
