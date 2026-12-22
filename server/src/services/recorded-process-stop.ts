import { currentProcessProbe, proveOwnerGone, type ProcessProbe } from "./owner-proof.js";
import { readWindowsProcessSnapshot } from "./windows-process-snapshot.js";

const CONTROL_PLANE_PROCESS_SPACE = "control_plane_host";

export type RecordedProcess = { pid: number; startedAt: Date | null; processGroupId?: number | null };

export function createRecordedProcessStopProof(options: {
  platform?: NodeJS.Platform;
  probe?: ProcessProbe;
  readSnapshot?: () => Promise<ReadonlyMap<number, Date | null>>;
} = {}) {
  const platform = options.platform ?? process.platform;
  const base = options.probe ?? currentProcessProbe();
  const readSnapshot = options.readSnapshot ?? readWindowsProcessSnapshot;
  let snapshot: Promise<ReadonlyMap<number, Date | null> | null> | undefined;

  return async function recordedProcessStopped(recorded: RecordedProcess): Promise<boolean> {
    const probe: ProcessProbe = { ...base, processSpace: CONTROL_PLANE_PROCESS_SPACE };
    if (platform === "win32" && base.pidExists(recorded.pid)) {
      const processes = await (snapshot ??= readSnapshot().catch(() => null));
      if (!processes) return false;
      probe.pidExists = pid => processes.has(pid);
      probe.readStartedAt = async pid => processes.get(pid) ?? null;
    }
    const proof = await proveOwnerGone({ kind: "local", scope: "agent_execution_stop", generation: null, host: null,
      processSpace: CONTROL_PLANE_PROCESS_SPACE, bootId: null, pid: recorded.pid,
      processStartedAt: recorded.startedAt?.toISOString() ?? null, processGroupId: recorded.processGroupId ?? null }, probe);
    return proof.verdict === "gone";
  };
}
