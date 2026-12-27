import type { heartbeatRuns } from "@corpforge/db";

export const SERVER_SHUTDOWN_INTERRUPTED_CODE = "server_shutdown_interrupted";

export type ServerShutdownCause = "requested" | "signal" | "server_error" | "host_lost";

export const SERVER_SHUTDOWN_CAUSE_KEY = "serverShutdownCause";

export const SERVER_LOST_CAUSE = "server_lost";

export const SERVER_OUTAGE_RETRY_REASON = "server_outage";
export const SERVER_OUTAGE_RETRY_MAX_ATTEMPTS = 5;

export const REQUESTED_SHUTDOWN_RETRY_REASON = "requested_shutdown";
export const REQUESTED_SHUTDOWN_PREPARATION_RETRY_REASON = "requested_shutdown_preparation";

type InterruptedRun = Pick<typeof heartbeatRuns.$inferSelect, "status"> & { errorCode?: string | null; resultJson?: unknown };

function savedCause(run: InterruptedRun): unknown {
  const result = run.resultJson;
  return typeof result === "object" && result !== null ? (result as Record<string, unknown>)[SERVER_SHUTDOWN_CAUSE_KEY] : undefined;
}

export function isRequestedShutdownInterruption(run: InterruptedRun): boolean {
  return run.status === "interrupted" && run.errorCode === SERVER_SHUTDOWN_INTERRUPTED_CODE && savedCause(run) === "requested";
}

export function isServerOutageInterruption(run: InterruptedRun): boolean {
  return run.status === "failed" && run.errorCode === "process_lost" && savedCause(run) === SERVER_LOST_CAUSE
    || run.status === "interrupted" && run.errorCode === SERVER_SHUTDOWN_INTERRUPTED_CODE && savedCause(run) === "host_lost";
}

export function isUnchargedServerInterruption(run: InterruptedRun): boolean {
  return isRequestedShutdownInterruption(run) || isServerOutageInterruption(run);
}
