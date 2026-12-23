import type { EndedLocalProcesses } from "@corpforge/adapter-utils/local-process-ledger";
import { currentProcessProbe } from "./owner-proof.js";
import type { RecordedProcess } from "./recorded-process-stop.js";
import { readWindowsProcessTable, type WindowsProcess } from "./windows-process-snapshot.js";

const START_TOLERANCE_MS = 1_000;
const WINDOWS_KERNEL_PIDS = new Set([0, 4]);

function lostItsParent(child: WindowsProcess, table: ReadonlyMap<number, WindowsProcess>): boolean {
  const parent = table.get(child.parentPid);
  return !parent || !parent.startedAt || !child.startedAt || parent.startedAt > child.startedAt;
}

function remainingWindowsProcesses(ended: EndedLocalProcesses, table: ReadonlyMap<number, WindowsProcess>): RecordedProcess[] {
  const earliest = ended.since.getTime() - START_TOLERANCE_MS;
  const endedPids = new Set(ended.processes.map(process => process.pid));
  const candidates = [...table].filter(([pid, row]) => !WINDOWS_KERNEL_PIDS.has(pid) &&
    (!row.startedAt || row.startedAt.getTime() >= earliest));
  const remaining = new Map<number, WindowsProcess>();
  for (let size = -1; size !== remaining.size;) {
    size = remaining.size;
    for (const [pid, row] of candidates) {
      if (endedPids.has(row.parentPid) || remaining.has(row.parentPid) || lostItsParent(row, table)) remaining.set(pid, row);
    }
  }
  return [...remaining].map(([pid, row]) => ({ pid, startedAt: row.startedAt, processGroupId: null }));
}

export async function findRemainingLocalProcesses(ended: EndedLocalProcesses, options: {
  platform?: NodeJS.Platform;
  readTable?: () => Promise<ReadonlyMap<number, WindowsProcess>>;
  processGroupExists?: (processGroupId: number) => boolean;
} = {}): Promise<RecordedProcess[] | null> {
  if (!ended.processes.length) return [];
  if ((options.platform ?? process.platform) === "win32") {
    const table = await (options.readTable ?? readWindowsProcessTable)().catch(() => null);
    return table && remainingWindowsProcesses(ended, table);
  }
  if (!ended.processes.every(process => process.ownsGroup)) return null;
  const groupExists = options.processGroupExists ?? currentProcessProbe().processGroupExists;
  return ended.processes.filter(process => groupExists(process.pid))
    .map(process => ({ pid: process.pid, startedAt: process.startedAt, processGroupId: process.pid }));
}
