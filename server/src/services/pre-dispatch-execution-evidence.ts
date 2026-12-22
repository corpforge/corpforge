import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@corpforge/db";
import { hasWorkspaceRestoreFailure } from "@corpforge/shared";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "./native-local-process-stop.js";
import { LEGACY_REPAIR_SUPPRESSED_CODE } from "./recovery/legacy-continuation.js";
import { hasRequiredWorkspaceRecovery, LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";

const RETAINED_EXECUTION_PROFILE_KEYS = ["nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace",
  "nativeWorkspaceFinalizationOwner", "sessionCheckpoint"] as const;

export function isPreDispatchResourceWait(run: Pick<typeof heartbeatRuns.$inferSelect,
  "runtimeMode" | "status" | "errorCode" | "resultJson">): boolean {
  const evidence = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  return run.runtimeMode === "legacy" && run.status === "cancelled" && evidence?.providerWorkStarted === false &&
    (run.errorCode === "workspace_busy" && evidence.kind === "workspace_wait" ||
      ["ai_connection_busy", "ai_connection_pool_exhausted", "provider_limit_wait", "activity_hours_wait"].includes(run.errorCode ?? "") &&
      evidence.kind === "ai_connection_wait");
}

export function executionStartedEventPredicate() {
  return or(isNotNull(heartbeatRunEvents.sourceEventId), inArray(heartbeatRunEvents.eventType,
    ["adapter.invoke", PROCESS_START_REQUESTED, PROCESS_IDENTITY_RECORDED, "harness.ready", "session.started",
      "session.resumed", "session.updated", "turn.started", "provider.event", "provider.rpc_result", "tool.execution.started"]));
}

function hasSettledPreparationReceipt(run: Pick<typeof heartbeatRuns.$inferSelect, "resultJson">): boolean {
  const receipt = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  return receipt?.kind === "bootstrap" && receipt.providerWorkStarted === false &&
    typeof receipt.preparationSettledAt === "string" && Number.isFinite(Date.parse(receipt.preparationSettledAt));
}

export async function isLegacyCancellationBeforeDispatch(db: Db, run: typeof heartbeatRuns.$inferSelect, retained: {
  coordinator: typeof nativeRunFinalizations.$inferSelect | undefined;
  leases: Array<typeof environmentLeases.$inferSelect>;
}): Promise<boolean> {
  const suppressedRepair = run.errorCode === LEGACY_REPAIR_SUPPRESSED_CODE && run.resultJson?.executionCancellation == null;
  if (!suppressedRepair && !hasSettledPreparationReceipt(run)) return false;
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled" || run.executionStage !== "settled" ||
      !run.finishedAt || run.controllerLeaseExpiresAt || retained.coordinator ||
      run.processPid || run.processGroupId || run.processStartedAt || run.sessionIdAfter ||
      run.nativeIssueId || run.nativeSessionId ||
      RETAINED_EXECUTION_PROFILE_KEYS.some(key => run.runnerProfileJson?.[key] != null) ||
      hasWorkspaceRestoreFailure(run.resultJson) || hasRequiredWorkspaceRecovery(run.resultJson) ||
      retained.leases.some(lease => !lease.releasedAt || lease.status === "pending_cleanup" ||
        lease.cleanupStatus === "failed" || lease.metadata?.pendingCleanupInFlight === true)) return false;
  const [started] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
    eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id),
    executionStartedEventPredicate(),
  )).limit(1);
  return !started;
}

/** Both dispatch cancellation policies require this same retained-evidence
 * proof. Each caller still owns its terminal status and admission receipt. */
export function noRetainedExecutionPredicate() {
  return and(
    isNull(heartbeatRuns.startedAt), isNull(heartbeatRuns.runtimeModeResolvedAt),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt),
    isNull(heartbeatRuns.nativeIssueId), isNull(heartbeatRuns.nativeSessionId), isNull(heartbeatRuns.sessionIdAfter),
    isNull(heartbeatRuns.controllerBootId), isNull(heartbeatRuns.controllerLeaseExpiresAt), isNull(heartbeatRuns.executionStage),
    sql`coalesce(${heartbeatRuns.resultJson}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'`,
    sql`coalesce(${heartbeatRuns.resultJson}->'workspaceRestoreRecovery'->>'schema', '') <> ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
    sql`not (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ?| array[${
      sql.join(RETAINED_EXECUTION_PROFILE_KEYS.map(key => sql`${key}`), sql`, `)}]::text[])`,
    sql`not exists (select 1 from ${nativeRunFinalizations}
      where ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} and ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${environmentLeases}
      where ${environmentLeases.companyId} = ${heartbeatRuns.companyId} and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${heartbeatRunEvents}
      where ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId),
        eq(heartbeatRunEvents.runId, heartbeatRuns.id), executionStartedEventPredicate())})`,
  );
}
