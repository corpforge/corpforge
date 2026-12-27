import type { heartbeatRuns } from "@corpforge/db";

export const SERVER_SHUTDOWN_INTERRUPTED_CODE = "server_shutdown_interrupted";

export type ServerShutdownCause = "requested" | "signal" | "server_error" | "host_lost";

export const SERVER_SHUTDOWN_CAUSE_KEY = "serverShutdownCause";

export const REQUESTED_SHUTDOWN_RETRY_REASON = "requested_shutdown";
export const REQUESTED_SHUTDOWN_PREPARATION_RETRY_REASON = "requested_shutdown_preparation";

export function isRequestedShutdownInterruption(
  run: Pick<typeof heartbeatRuns.$inferSelect, "status"> & { errorCode?: string | null; resultJson?: unknown },
): boolean {
  const result = run.resultJson;
  return run.status === "interrupted" && run.errorCode === SERVER_SHUTDOWN_INTERRUPTED_CODE
    && typeof result === "object" && result !== null
    && (result as Record<string, unknown>)[SERVER_SHUTDOWN_CAUSE_KEY] === "requested";
}
