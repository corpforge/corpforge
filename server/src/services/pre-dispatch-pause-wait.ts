import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@corpforge/db";
import { noRetainedExecutionPredicate } from "./pre-dispatch-execution-evidence.js";

type Run = typeof heartbeatRuns.$inferSelect;

export const AGENT_PAUSED_ERROR_CODE = "agent_paused";
export const UNCONFIRMED_STOP_PROVIDERS: readonly string[] = ["openai_dot", "muse"];

export function unstartedPauseStopPredicate() {
  return and(
    eq(heartbeatRuns.runtimeMode, "legacy"), eq(heartbeatRuns.status, "cancelled"), isNotNull(heartbeatRuns.finishedAt),
    or(eq(heartbeatRuns.errorCode, AGENT_PAUSED_ERROR_CODE), and(eq(heartbeatRuns.errorCode, "cancelled"),
      sql`coalesce(${heartbeatRuns.resultJson}->'pauseStop'->'holds', '[]'::jsonb) ? 'manual'`)),
    sql`coalesce(${heartbeatRuns.contextSnapshot}->'explicitUserContinuation', 'null'::jsonb) = 'null'::jsonb`,
    sql`not exists (select 1 from ${agents} where ${agents.companyId} = ${heartbeatRuns.companyId} and ${agents.id} = ${heartbeatRuns.agentId}
      and ${agents.adapterConfig}->>'provider' in (${sql.join(UNCONFIRMED_STOP_PROVIDERS.map(provider => sql`${provider}`), sql`, `)}))`,
    noRetainedExecutionPredicate(),
  );
}

export async function readUnstartedPauseStop(db: Db, input: { companyId: string; runId: string }) {
  const [run] = await db.select({ scheduledRetryReason: heartbeatRuns.scheduledRetryReason, contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId), unstartedPauseStopPredicate(),
    )).limit(1);
  return run ?? null;
}

export async function isUnstartedPauseStopVerified(db: Db, run: Pick<Run, "id" | "companyId" | "runtimeMode" | "status">): Promise<boolean> {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled") return false;
  return await readUnstartedPauseStop(db, { companyId: run.companyId, runId: run.id }) !== null;
}
