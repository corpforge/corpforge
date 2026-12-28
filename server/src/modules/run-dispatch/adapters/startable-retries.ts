import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import { agents, companies, heartbeatRuns, issues, projects, type Db } from "@corpforge/db";
import { parseObject } from "../../../adapters/utils.js";
import { evaluateAgentInvokability } from "../../../services/agent-invokability.js";
import { hasConversationContinuationPolicy } from "../../../services/conversation-continuation.js";
import { isHeartbeatWakeOnDemandEnabled } from "../../../services/heartbeat-policy.js";
import { parseIssueExecutionState } from "../../../services/issue-execution-policy.js";
import { issueTreeControlService } from "../../../services/issue-tree-control.js";
import { connectionContinuationPendingResponse } from "../../../services/satisfied-connection-intents.js";
import { REQUESTED_SHUTDOWN_PREPARATION_RETRY_REASON } from "../../../services/server-shutdown-cause.js";
import { decideScheduledRetryGate } from "../domain/policy.js";
import { AGENT_PAUSE_LIFTED_RETRY_REASON, isNonAssigneeWorkspaceBusyRetry, PROVIDER_CONNECTION_WAIT_RETRY_REASON,
  resumesMaxTurnContinuation } from "../domain/wake-context.js";
import { buildReviewParticipantFacts, classifyRetryReasonKind } from "./retry-facts.js";

const RETRY_START_GRACE_MS = 5 * 60_000;

export type StartableScheduledRetry = { runId: string; issueId: string; recoveryActionId: string | null };

type DependencyReadiness = Map<string, {
  isDependencyReady: boolean;
  unresolvedBlockerIssueIds: string[];
  unresolvedBlockerCount: number;
}>;

export async function listStartableScheduledRetries(db: Db, input: {
  companyId: string;
  issueIds?: string[];
  recoveryActionIds?: string[];
  now: Date;
  readDependencyReadiness: (issueIds: string[]) => Promise<DependencyReadiness>;
}): Promise<StartableScheduledRetry[]> {
  const { companyId, now } = input;
  const issueIdSql = sql<string | null>`coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId')`;
  const recoveryActionIdSql = sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId'`;
  const targets = [
    ...(input.issueIds?.length ? [inArray(issueIdSql, input.issueIds)] : []),
    ...(input.recoveryActionIds?.length ? [inArray(recoveryActionIdSql, input.recoveryActionIds)] : []),
  ];
  if (targets.length === 0) return [];

  const runs = await db.select({
    id: heartbeatRuns.id,
    agentId: heartbeatRuns.agentId,
    issueId: issueIdSql,
    recoveryActionId: recoveryActionIdSql,
    contextSnapshot: heartbeatRuns.contextSnapshot,
    scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
    responsibleUserId: heartbeatRuns.responsibleUserId,
    runtimeMode: heartbeatRuns.runtimeMode,
    resultJson: heartbeatRuns.resultJson,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    eq(heartbeatRuns.status, "scheduled_retry"),
    gt(heartbeatRuns.scheduledRetryAt, new Date(now.getTime() - RETRY_START_GRACE_MS)),
    sql`jsonb_typeof(${heartbeatRuns.resultJson}->'startupCancellation') is distinct from 'object'`,
    or(...targets),
  ));
  const issueIds = [...new Set(runs.flatMap(run => run.issueId ? [run.issueId] : []))];
  if (issueIds.length === 0) return [];

  const [issueRows, roster, readiness, pauseHolds] = await Promise.all([
    db.select({
      id: issues.id,
      companyId: issues.companyId,
      projectId: issues.projectId,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      executionRunId: issues.executionRunId,
      checkoutRunId: issues.checkoutRunId,
      executionState: issues.executionState,
      companyPaused: sql<boolean>`${companies.status} = 'paused' or ${companies.pausedAt} is not null`,
      projectPaused: sql<boolean>`${projects.pausedAt} is not null`,
    }).from(issues)
      .innerJoin(companies, eq(companies.id, issues.companyId))
      .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, issues.companyId)))
      .where(and(eq(issues.companyId, companyId), inArray(sql<string>`${issues.id}::text`, issueIds))),
    db.select({ id: agents.id, companyId: agents.companyId, name: agents.name, reportsTo: agents.reportsTo,
      status: agents.status, runtimeConfig: agents.runtimeConfig })
      .from(agents).where(eq(agents.companyId, companyId)),
    input.readDependencyReadiness(issueIds),
    issueTreeControlService(db).listActivePauseHolds(companyId, issueIds),
  ]);
  const issuesById = new Map(issueRows.map(issue => [issue.id, issue]));

  const startable: StartableScheduledRetry[] = [];
  for (const run of runs) {
    const issue = run.issueId ? issuesById.get(run.issueId) : undefined;
    const agent = roster.find(row => row.id === run.agentId);
    if (!issue || !agent) continue;
    const context = parseObject(run.contextSnapshot);
    const retryReason = typeof context.retryReason === "string" && context.retryReason.trim()
      ? context.retryReason : run.scheduledRetryReason;
    const retryReasonKind = classifyRetryReasonKind(retryReason);
    const fromAnotherAgent = isNonAssigneeWorkspaceBusyRetry(retryReason, context);
    if (fromAnotherAgent && issue.assigneeAgentId !== run.agentId && issue.executionRunId !== run.id) continue;

    const waitsForResponse = (run.runtimeMode === "legacy" && hasConversationContinuationPolicy(run.resultJson))
      || retryReason === "interrupted_preparation" || retryReason === REQUESTED_SHUTDOWN_PREPARATION_RETRY_REASON
      || retryReason === PROVIDER_CONNECTION_WAIT_RETRY_REASON || retryReason === AGENT_PAUSE_LIFTED_RETRY_REASON;
    const dependencies = readiness.get(issue.id);
    const pausedScope = issue.companyPaused ? { scopeType: "company", scopeId: companyId }
      : issue.projectPaused ? { scopeType: "project", scopeId: issue.projectId! } : null;
    const gate = decideScheduledRetryGate({
      runId: run.id,
      runAgentId: run.agentId,
      issueId: issue.id,
      retryReasonKind,
      resumesMaxTurnContinuation: resumesMaxTurnContinuation({ retryReason, scheduledRetryReason: run.scheduledRetryReason,
        contextSnapshot: context }),
      enforceIssueExecutionLock: retryReasonKind === "max_turn_continuation" || retryReasonKind === "ai_connection_wait",
      isNonAssigneeWorkspaceBusyRetry: fromAnotherAgent,
      budgetBlock: pausedScope && { ...pausedScope, reason: "Paused scopes do not start work." },
      agentInvokable: evaluateAgentInvokability(agent, roster).invokable,
      agentInvokabilityDetails: {},
      agentInvokabilityInvalidOrgChain: false,
      heartbeatWakeOnDemandEnabled: isHeartbeatWakeOnDemandEnabled(agent),
      issueFound: true,
      issueStatus: issue.status,
      issueAssigneeAgentId: issue.assigneeAgentId,
      issueExecutionRunId: issue.executionRunId,
      issueCheckoutRunId: issue.checkoutRunId,
      reviewParticipant: buildReviewParticipantFacts({
        isInReview: issue.status === "in_review",
        executionState: parseIssueExecutionState(issue.executionState),
      }),
      activePauseHold: pauseHolds.get(issue.id) ?? null,
      dependenciesBlocked: dependencies && !dependencies.isDependencyReady ? dependencies : null,
      dispositionRepair: null,
      pendingResponse: waitsForResponse
        ? await connectionContinuationPendingResponse(db, issue, run.responsibleUserId, run.id) : null,
    }, now);
    if (gate.allowed) startable.push({ runId: run.id, issueId: issue.id, recoveryActionId: run.recoveryActionId });
  }
  return startable;
}
