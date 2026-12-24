import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { agents, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@corpforge/db";
import type { AdapterEnvironmentCheck, AdapterEnvironmentTestResult } from "@corpforge/adapter-utils";
import {
  agentHarnessType,
  NATIVE_PROVIDER_USAGE_LIMIT_CAUSE,
  PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
  scheduledRetryWaitKind,
  type AgentProviderLimitWait,
  type ProviderLimitCheckResult,
} from "@corpforge/shared";
import { findActiveServerAdapter } from "../../adapters/index.js";
import { parseObject } from "../../adapters/utils.js";
import { HttpError } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import type { RunDispatch } from "../../modules/run-dispatch/index.js";
import { recordProviderUsageConfirmed, recordedProviderAccount } from "../agent-provider-rate-limits.js";
import { agentHarnessTestService, assertHarnessTestPassed } from "../agent-harness-verification.js";
import {
  agentProviderLimitCooldown,
  NATIVE_PROVIDER_LIMIT_WINDOW_MS,
  PROVIDER_LIMIT_CATEGORIES,
  PROVIDER_LIMIT_ERROR_CODES,
} from "../native-runtime/native-startup-retry.js";
import { requestProviderLimitResumeRetry, type PrepareChatRetry } from "../native-runtime/provider-limit-resume.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { resolveProviderAccount, type ProviderAccount } from "../provider-account.js";

type Agent = typeof agents.$inferSelect;
type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Actor = { actorType: "user"; actorId: string };

type LimitWait = {
  kind: "scheduled_retry" | "monitor" | "hold" | "evidence";
  id: string;
  agentId: string;
  issueId: string | null;
  sourceRunId: string | null;
  responsibleUserId: string | null;
  resetAt: Date | null;
};
type ResolvedWait = LimitWait & { agent: Agent; account: ProviderAccount | null; environmentId: string | null; recordedAs: string };

type UsageProbe =
  | { outcome: "available" }
  | { outcome: "limited" }
  | { outcome: "failed"; reason: string };

export interface ProviderLimitCheckDependencies {
  pluginWorkerManager?: PluginWorkerManager;
  runDispatch: Pick<RunDispatch, "evaluateScheduledRetryGate">;
  advanceScheduledRetry: (scheduled: { run: HeartbeatRun; agentName: string | null }, input: { actor: Actor; now: Date }) =>
    Promise<{ runId: string; promotion: { outcome: string } } | null>;
  triggerIssueMonitor: (issueId: string, input: Actor & { now: Date }) => Promise<{ outcome: string }>;
  resumeTaskRetry: (companyId: string, requestId: string) => Promise<unknown>;
  canStartWork: (agent: Agent, issueId: string | null) => Promise<boolean>;
}

const activeChecks = new Map<string, Promise<ProviderLimitCheckResult>>();

const PROBE_FAILURES: Record<string, string> = {
  harness_auth_failed: "the provider did not accept the agent's credentials",
  harness_model_unavailable: "the agent's model is not available",
  harness_command_unavailable: "the agent's command was not found",
  harness_cwd_invalid: "the agent's working directory is not valid",
  harness_probe_timed_out: "the provider did not answer in time",
  harness_probe_unexpected_output: "the provider's answer could not be confirmed",
  test_environment_unavailable: "the agent's environment is not available",
  ai_connection_pool_selects_account: "the agent's connection pool selects an account for each task",
};

const isModelRequest = (check: AdapterEnvironmentCheck) => check.code.includes("hello_probe");
const isUsageConfirmed = (check: AdapterEnvironmentCheck) => check.level === "info" && /hello_probe_(passed|succeeded)$/.test(check.code);

export function classifyUsageProbe(result: AdapterEnvironmentTestResult): UsageProbe {
  if (result.checks.some(check => check.usageLimited)) return { outcome: "limited" };
  if (result.checks.some(isUsageConfirmed)) return { outcome: "available" };
  if (result.checks.some(check => /_hello_probe_time(?:d_)?out$/.test(check.code))) {
    return { outcome: "failed", reason: PROBE_FAILURES.harness_probe_timed_out! };
  }
  if (result.status !== "fail" && !result.checks.some(isModelRequest)) {
    return { outcome: "failed", reason: "this agent's connection test does not send a request that proves usage" };
  }
  try {
    assertHarnessTestPassed(result);
  } catch (error) {
    const known = PROBE_FAILURES[String((error as { code?: unknown }).code)];
    if (known) return { outcome: "failed", reason: known };
  }
  return { outcome: "failed", reason: "the test request did not finish" };
}

function describeProbeError(error: unknown): string {
  const details = parseObject((error as { details?: unknown } | null)?.details);
  const known = PROBE_FAILURES[String((error as { code?: unknown } | null)?.code ?? details.code)];
  if (known) return known;
  return error instanceof HttpError && error.status < 500 ? error.message.replace(/\.$/, "") : "the test request did not finish";
}

export function createProviderLimitCheck(db: Db, deps: ProviderLimitCheckDependencies) {
  const harness = agentHarnessTestService(db, deps.pluginWorkerManager);

  async function findWaits(companyId: string): Promise<LimitWait[]> {
    const [retries, monitors, holds] = await Promise.all([
      db.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, responsibleUserId: heartbeatRuns.responsibleUserId,
        retryOfRunId: heartbeatRuns.retryOfRunId, scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
        scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
        issueId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
        wakeReason: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'wakeReason'`,
        errorFamily: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'errorFamily'`,
      }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "scheduled_retry"))),
      db.select({ id: issues.id, nextCheckAt: issues.monitorNextCheckAt, responsibleUserId: issues.responsibleUserId,
        sourceRunId: sql<string | null>`${issues.executionPolicy} #>> '{monitor,externalRef}'`,
        agentId: heartbeatRuns.agentId, runUserId: heartbeatRuns.responsibleUserId,
      }).from(issues).innerJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, issues.companyId),
        sql`${heartbeatRuns.id}::text = ${issues.executionPolicy} #>> '{monitor,externalRef}'`))
        .where(and(eq(issues.companyId, companyId), isNotNull(issues.monitorNextCheckAt), isNull(issues.assigneeUserId),
          inArray(issues.status, ["in_progress", "in_review"]),
          sql`${issues.executionPolicy} #>> '{monitor,serviceName}' = ${PROVIDER_QUOTA_MONITOR_SERVICE_NAME}`)),
      db.select({ id: issueRecoveryActions.id, issueId: issueRecoveryActions.sourceIssueId, sourceRunId: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId, responsibleUserId: heartbeatRuns.responsibleUserId,
        resetAt: sql<string | null>`${issueRecoveryActions.evidence} ->> 'providerLimitResetAt'`,
      }).from(issueRecoveryActions)
        .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, issueRecoveryActions.companyId),
          sql`${heartbeatRuns.id}::text = ${issueRecoveryActions.evidence} ->> 'runId'`))
        .innerJoin(issues, and(eq(issues.companyId, issueRecoveryActions.companyId), eq(issues.id, issueRecoveryActions.sourceIssueId)))
        .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.status, "active"),
          eq(issueRecoveryActions.kind, "active_run_watchdog"), eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT_CAUSE),
          isNull(issueRecoveryActions.resolvedAt), sql`${issues.status} not in ('done', 'cancelled')`,
          sql`${issueRecoveryActions.evidence} -> 'providerLimitResume' ->> 'state' is distinct from 'requested'`)),
    ]);
    const limited = retries.filter(run => scheduledRetryWaitKind(run) === "provider_limit");
    const parentIds = limited.flatMap(run => run.retryOfRunId ? [run.retryOfRunId] : []);
    const parents = new Map((parentIds.length ? await db.select({ id: heartbeatRuns.id,
      sourceRunId: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,sourceRunId}'`,
    }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, parentIds))) : [])
      .map(run => [run.id, run.sourceRunId ?? run.id]));
    return [
      ...limited.map(run => ({ kind: "scheduled_retry" as const, id: run.id, agentId: run.agentId, issueId: run.issueId,
        sourceRunId: run.retryOfRunId ? parents.get(run.retryOfRunId) ?? null : null,
        responsibleUserId: run.responsibleUserId, resetAt: run.scheduledRetryAt })),
      ...monitors.map(issue => ({ kind: "monitor" as const, id: issue.id, agentId: issue.agentId, issueId: issue.id,
        sourceRunId: issue.sourceRunId, responsibleUserId: issue.runUserId ?? issue.responsibleUserId, resetAt: issue.nextCheckAt })),
      ...holds.map(hold => ({ kind: "hold" as const, id: hold.id, agentId: hold.agentId, issueId: hold.issueId,
        sourceRunId: hold.sourceRunId, responsibleUserId: hold.responsibleUserId,
        resetAt: hold.resetAt ? new Date(hold.resetAt) : null })),
    ];
  }

  async function findIdleEvidence(companyId: string, waitingAgentIds: Set<string>, now: Date): Promise<LimitWait[]> {
    const limitedAgents = await db.selectDistinct({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), gte(heartbeatRuns.startedAt, new Date(now.getTime() - NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
      or(inArray(heartbeatRuns.errorCode, PROVIDER_LIMIT_ERROR_CODES),
        inArray(sql<string>`${heartbeatRuns.resultJson} #>> '{providerFailure,category}'`, PROVIDER_LIMIT_CATEGORIES))));
    const idle: LimitWait[] = [];
    for (const { agentId } of limitedAgents) {
      if (waitingAgentIds.has(agentId)) continue;
      const cooldown = await agentProviderLimitCooldown(db, { companyId, agentId, now });
      if (!cooldown?.sourceRunId) continue;
      const [source] = await db.select({ responsibleUserId: heartbeatRuns.responsibleUserId }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, cooldown.sourceRunId)));
      idle.push({ kind: "evidence", id: agentId, agentId, issueId: null, sourceRunId: cooldown.sourceRunId,
        responsibleUserId: source?.responsibleUserId ?? null, resetAt: cooldown.resetAt });
    }
    return idle;
  }

  async function resolveWaits(companyId: string, waits: LimitWait[]): Promise<ResolvedWait[]> {
    if (!waits.length) return [];
    const sourceIds = [...new Set(waits.flatMap(wait => wait.sourceRunId ? [wait.sourceRunId] : []))];
    const [agentRows, sources] = await Promise.all([
      db.select().from(agents).where(and(eq(agents.companyId, companyId),
        inArray(agents.id, [...new Set(waits.map(wait => wait.agentId))]))),
      sourceIds.length ? db.select({ id: heartbeatRuns.id,
        grantId: sql<string | null>`${heartbeatRuns.contextSnapshot} #>> '{aiConnection,grantId}'`,
        environmentId: sql<string | null>`${heartbeatRuns.contextSnapshot} #>> '{corpforgeEnvironment,id}'`,
      }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, sourceIds))) : [],
    ]);
    const agentById = new Map(agentRows.map(agent => [agent.id, agent]));
    const sourceById = new Map(sources.map(source => [source.id, source]));
    const accounts = new Map<string, Promise<ProviderAccount | null>>();
    const resolved: ResolvedWait[] = [];
    for (const wait of waits) {
      const agent = agentById.get(wait.agentId);
      if (!agent) continue;
      const source = wait.sourceRunId ? sourceById.get(wait.sourceRunId) : undefined;
      const environmentId = source?.environmentId ?? agent.defaultEnvironmentId;
      const cacheKey = `${agent.id}:${wait.responsibleUserId ?? ""}:${environmentId ?? ""}`;
      const account = accounts.get(cacheKey)
        ?? resolveProviderAccount(db, { agent, responsibleUserId: wait.responsibleUserId, environmentId });
      accounts.set(cacheKey, account);
      resolved.push({ ...wait, agent, environmentId, account: await account, recordedAs: recordedProviderAccount(source?.grantId) });
    }
    return resolved;
  }

  async function probeUsage(target: ResolvedWait): Promise<UsageProbe> {
    const { agent } = target;
    try {
      const prepared = await harness.prepare(agent, { responsibleUserId: target.responsibleUserId, actorId: "provider-limit-check",
        environmentId: target.environmentId });
      return await harness.run(agent, prepared, async result => classifyUsageProbe(result), async (result, input) => {
        const remote = input.executionTarget?.kind === "remote" ? input.executionTarget : null;
        if (result.status === "fail" || result.checks.some(isModelRequest) || input.config.managedAiRouting
          || input.config.homeMode === "preconfigured" || (remote?.transport === "sandbox" && remote.runnerTask)) return result;
        const cliType = agentHarnessType(agent.adapterType, input.config);
        if (cliType === agent.adapterType && !result.checks.some(check => check.code.endsWith("_engine_selected"))) return result;
        const cli = findActiveServerAdapter(cliType);
        return cli ? cli.testEnvironment({ ...input, adapterType: cliType, config: { ...input.config, engine: "cli" } }) : result;
      });
    } catch (error) {
      logger.warn({ err: error, agentId: agent.id }, "provider usage check did not finish");
      return { outcome: "failed", reason: describeProbeError(error) };
    }
  }

  async function startScheduledRetry(companyId: string, runId: string, actor: Actor): Promise<boolean> {
    const [scheduled] = await db.select({ run: heartbeatRuns, agentName: agents.name }).from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "scheduled_retry")));
    if (!scheduled) return false;
    const now = new Date();
    const gate = await deps.runDispatch.evaluateScheduledRetryGate({ runId, companyId, now,
      retryReasonOverride: scheduled.run.scheduledRetryReason ?? "" });
    if (!gate.allowed) return false;
    const advanced = await deps.advanceScheduledRetry(scheduled, { actor, now });
    return advanced?.promotion.outcome === "promoted";
  }

  async function resumeWait(companyId: string, wait: ResolvedWait, actor: Actor, prepareChatRetry?: PrepareChatRetry): Promise<boolean> {
    if (wait.kind === "scheduled_retry") return startScheduledRetry(companyId, wait.id, actor);
    if (!await deps.canStartWork(wait.agent, wait.issueId)) return false;
    if (wait.kind === "monitor") {
      const triggered = await deps.triggerIssueMonitor(wait.id, { ...actor, now: new Date() });
      if (triggered.outcome !== "triggered" || !wait.sourceRunId) return false;
      const [successor] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, wait.sourceRunId),
        eq(heartbeatRuns.status, "scheduled_retry"), ne(heartbeatRuns.id, wait.sourceRunId),
      )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
      return successor ? startScheduledRetry(companyId, successor.id, actor) : false;
    }
    const requested = await requestProviderLimitResumeRetry(db, { companyId, actionId: wait.id, prepareChatRetry, usageConfirmed: true });
    if (!requested.requested) return false;
    await deps.resumeTaskRetry(companyId, requested.requestId).catch((error: unknown) =>
      logger.warn({ err: error, actionId: wait.id }, "provider limit Retry remains queued"));
    return true;
  }

  async function runCheck(companyId: string, target: ResolvedWait, input: { actor: Actor; prepareChatRetry?: PrepareChatRetry }): Promise<ProviderLimitCheckResult> {
    const startedAt = new Date();
    const probe = await probeUsage(target);
    if (probe.outcome === "limited") {
      return { outcome: "still_limited", resumed: 0, keptWaiting: 0,
        message: "The provider still reports a usage limit for this account. Nothing was started and the scheduled time did not change." };
    }
    if (probe.outcome === "failed") {
      return { outcome: "check_failed", resumed: 0, keptWaiting: 0,
        message: `CorpForge could not check the usage limit: ${probe.reason}. Nothing was started and the scheduled time did not change.` };
    }
    const waits = await findWaits(companyId);
    const idle = await findIdleEvidence(companyId, new Set(waits.map(wait => wait.agentId)), startedAt);
    const sameAccount = (wait: ResolvedWait) => (wait.kind === target.kind && wait.id === target.id)
      || (target.account ? wait.account?.key === target.account.key
        : wait.agentId === target.agentId && wait.responsibleUserId === target.responsibleUserId && wait.environmentId === target.environmentId);
    const covered = (await resolveWaits(companyId, [...waits, ...idle])).filter(sameAccount);
    const accountsByAgent = new Map<string, Set<string>>();
    for (const wait of covered) {
      const accounts = accountsByAgent.get(wait.agentId) ?? new Set<string>();
      accounts.add(wait.recordedAs);
      if (wait.account) accounts.add(wait.account.recordedAs);
      accountsByAgent.set(wait.agentId, accounts);
    }
    await recordProviderUsageConfirmed(db, { companyId, confirmedAt: startedAt, accountsByAgent });
    let resumed = 0, keptWaiting = 0;
    const order = { monitor: 0, scheduled_retry: 1, hold: 2, evidence: 3 };
    for (const wait of covered.filter(item => item.kind !== "evidence").sort((a, b) => order[a.kind] - order[b.kind])) {
      const started = await resumeWait(companyId, wait, input.actor, input.prepareChatRetry).catch((error: unknown) => {
        logger.warn({ err: error, waitKind: wait.kind, waitId: wait.id }, "provider limit wait could not resume");
        return false;
      });
      if (started) resumed += 1; else keptWaiting += 1;
    }
    const tasks = (count: number) => `${count} ${count === 1 ? "task" : "tasks"}`;
    return { outcome: "usage_available", resumed, keptWaiting,
      message: `Usage is available. CorpForge resumed ${tasks(resumed)} that waited for this account.${
        keptWaiting ? ` ${tasks(keptWaiting)} did not start because another control still applies.` : ""}` };
  }

  async function checkProviderLimit(input: {
    companyId: string; agentId?: string; issueId?: string; actor: Actor; prepareChatRetry?: PrepareChatRetry;
  }): Promise<ProviderLimitCheckResult> {
    const { companyId } = input;
    const candidates = (await findWaits(companyId)).filter(wait => input.issueId
      ? wait.issueId === input.issueId : wait.agentId === input.agentId);
    const [target] = await resolveWaits(companyId, candidates
      .sort((a, b) => (a.resetAt?.getTime() ?? 0) - (b.resetAt?.getTime() ?? 0)).slice(0, 1));
    const key = target ? target.account?.key ?? `wait:${companyId}:${target.agentId}` : null;
    const active = key ? activeChecks.get(key) : undefined;
    if (active) return active;
    if (!target || !key) {
      return { outcome: "nothing_waiting", resumed: 0, keptWaiting: 0, message: "No work is waiting for a provider usage limit here." };
    }
    const check = runCheck(companyId, target, input).finally(() => { activeChecks.delete(key); });
    activeChecks.set(key, check);
    return check;
  }

  async function agentProviderLimitWait(companyId: string, agentId: string): Promise<AgentProviderLimitWait> {
    const waits = (await findWaits(companyId)).filter(wait => wait.agentId === agentId);
    const resets = waits.flatMap(wait => wait.resetAt ? [wait.resetAt.getTime()] : []);
    return { waiting: waits.length, resetAt: resets.length ? new Date(Math.min(...resets)).toISOString() : null };
  }

  return { checkProviderLimit, agentProviderLimitWait };
}
