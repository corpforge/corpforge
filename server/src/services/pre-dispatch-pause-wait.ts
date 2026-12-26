import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@corpforge/db";
import { isPreDispatchResourceWait, noRetainedExecutionPredicate } from "./pre-dispatch-execution-evidence.js";

type Run = typeof heartbeatRuns.$inferSelect;

export const AGENT_PAUSED_ERROR_CODE = "agent_paused";

function unstartedPauseStopPredicate() {
  return and(
    eq(heartbeatRuns.runtimeMode, "legacy"), eq(heartbeatRuns.status, "cancelled"), isNotNull(heartbeatRuns.finishedAt),
    or(eq(heartbeatRuns.errorCode, AGENT_PAUSED_ERROR_CODE), and(eq(heartbeatRuns.errorCode, "cancelled"),
      sql`coalesce(${heartbeatRuns.resultJson}->'pauseStop'->'holds', '[]'::jsonb) ? 'manual'`)),
    sql`coalesce(${heartbeatRuns.contextSnapshot}->'explicitUserContinuation', 'null'::jsonb) = 'null'::jsonb`,
    noRetainedExecutionPredicate(),
  );
}

export async function isUnstartedPauseStopVerified(db: Db, run: Pick<Run, "id" | "companyId" | "runtimeMode" | "status">): Promise<boolean> {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled") return false;
  const [verified] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), unstartedPauseStopPredicate(),
  )).limit(1);
  return Boolean(verified);
}

export async function readUnstartedStop(db: Db, input: { companyId: string; runId: string }): Promise<"pause" | "resource_wait" | null> {
  const [run] = await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId),
  )).limit(1);
  if (!run) return null;
  if (await isUnstartedPauseStopVerified(db, run)) return "pause";
  return isPreDispatchResourceWait(run) ? "resource_wait" : null;
}
