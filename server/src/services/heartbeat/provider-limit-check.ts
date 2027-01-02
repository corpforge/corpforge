import { and, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { agentRuntimeState, agents, agentWakeupRequests, companies, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@corpforge/db";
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
import { HttpError, isRetryableHttpError } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import type { RunDispatch } from "../../modules/run-dispatch/index.js";
import { companyProviderUsageConfirmations, hasProviderUsageConfirmation, recordProviderUsageConfirmed } from "../agent-provider-rate-limits.js";
import { readAiConnectionConfigurationFailure } from "../ai-connection-configuration-failure.js";
import { agentHarnessTestService, assertHarnessTestPassed } from "../agent-harness-verification.js";
import {
  agentProviderLimitCooldown,
  NATIVE_PROVIDER_LIMIT_WINDOW_MS,
  PROVIDER_LIMIT_CATEGORIES,
  PROVIDER_LIMIT_ERROR_CODES,
} from "../native-runtime/native-startup-retry.js";
import { providerLimitResumeDeadline, readNativeUsageLimitReset, requestProviderLimitResumeRetry, type PrepareChatRetry } from "../native-runtime/provider-limit-resume.js";
import type { PluginWorkerManager } from "../plugin-worker-manager.js";
import { managedProviderAccount, resolveProviderAccount, resolveProviderModel, resolveTaskProvider, type RoutineEnvReader, type TaskProvider } from "../provider-account.js";
import { describeProviderModel, PROVIDER_LIMIT_IDENTITY_KEY, providerLimitIdentity, providerLimitIdentityKey, readProviderLimitAccount, readProviderLimitIdentity } from "../provider-limit-identity.js";

type Agent = typeof agents.$inferSelect;
type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Actor = { actorType: "user" | "system"; actorId: string };

type LimitWait = {
  kind: "scheduled_retry" | "monitor" | "hold" | "evidence";
  id: string;
  agentId: string;
  issueId: string | null;
  projectId?: string | null;
  sourceRunId: string | null;
  responsibleUserId: string | null | undefined;
  resetAt: Date | null;
};
type ResolvedWait = LimitWait & { provider: TaskProvider; key: string | null; limitedKey: string | null; limitedAccount: string | null; limitedAt: Date | null };
type CheckableWait = ResolvedWait & { key: string; limitedKey: string };
type WaitGroup = { model: string; waits: CheckableWait[] };

type UsageProbe =
  | { outcome: "available" }
  | { outcome: "limited" }
  | { outcome: "failed"; reason: string; notSent?: "account_changed" | "wait_ended" };
type ResumeReason = "usage_confirmed" | "account_changed";
type ResumeResult = "started" | "pending" | "stopped";

export interface ProviderLimitCheckDependencies {
  pluginWorkerManager?: PluginWorkerManager;
  readRoutineEnv: RoutineEnvReader;
  previewResponsibleUserId: (run: HeartbeatRun) => Promise<string | null | undefined>;
  runDispatch: Pick<RunDispatch, "evaluateScheduledRetryGate">;
  advanceScheduledRetry: (scheduled: { run: HeartbeatRun; agentName: string | null }, input: { actor: Actor; now: Date }) =>
    Promise<{ runId: string; promotion: { outcome: string } } | null>;
  triggerIssueMonitor: (issueId: string, input: Actor & { now: Date; expectedQuotaSourceRunId: string }) => Promise<{ outcome: string }>;
  resumeTaskRetry: (companyId: string, requestId: string) => Promise<unknown>;
  worktreeExecutionCutoff: () => Promise<Date | null>;
  canStartWork: (agent: Agent, issueId: string | null) => Promise<boolean>;
}

const activeChecks = new Map<string, Promise<ProviderLimitCheckResult>>();
const activeResumes = new Map<string, Promise<unknown>>();

async function resumeInTurn<T>(companyId: string, work: () => Promise<T>): Promise<T> {
  const previous = activeResumes.get(companyId);
  const turn = (async () => {
    await previous?.catch(() => undefined);
    return work();
  })();
  activeResumes.set(companyId, turn);
  try {
    return await turn;
  } finally {
    if (activeResumes.get(companyId) === turn) activeResumes.delete(companyId);
  }
}

const PROBE_FAILURES: Record<string, string> = {
  harness_auth_failed: "the provider did not accept the agent's credentials",
  harness_model_unavailable: "the agent's model is not available",
  harness_command_unavailable: "the agent's command was not found",
  harness_cwd_invalid: "the agent's working directory is not valid",
  harness_probe_timed_out: "the provider did not answer in time",
  harness_probe_unexpected_output: "the provider's answer could not be confirmed",
  test_environment_unavailable: "the agent's environment is not available",
  managed_sandbox_unavailable: "the agent's environment is not available",
  ai_connection_pool_selects_account: "the agent's connection pool selects an account for each task",
  provider_account_changed: "the agent's account or model changed during the check",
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
  return readAiConnectionConfigurationFailure(error) ? "the agent's AI connection is not ready" : "the test request did not finish";
}

export function createProviderLimitCheck(db: Db, deps: ProviderLimitCheckDependencies) {
  const harness = agentHarnessTestService(db, deps.pluginWorkerManager);

  async function findWaits(companyId: string): Promise<LimitWait[]> {
    const [retries, monitors, holds] = await Promise.all([
      db.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, responsibleUserId: heartbeatRuns.responsibleUserId,
        retryOfRunId: heartbeatRuns.retryOfRunId, scheduledRetryAt: heartbeatRuns.scheduledRetryAt,
        scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
        issueId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
        projectId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'projectId'`,
        wakeReason: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'wakeReason'`,
        errorFamily: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'errorFamily'`,
      }).from(heartbeatRuns).leftJoin(issues, and(eq(issues.companyId, heartbeatRuns.companyId),
        sql`${issues.id}::text = ${heartbeatRuns.contextSnapshot} ->> 'issueId'`))
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "scheduled_retry"),
          or(isNull(issues.id), notInArray(issues.status, ["done", "cancelled"])))),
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
      ...limited.map(run => ({ kind: "scheduled_retry" as const, id: run.id, agentId: run.agentId, issueId: run.issueId, projectId: run.projectId,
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
        identity: sql<unknown>`${heartbeatRuns.contextSnapshot} -> '${sql.raw(PROVIDER_LIMIT_IDENTITY_KEY)}'`,
        limitedAt: sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`.mapWith(heartbeatRuns.updatedAt),
      }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, sourceIds))) : [],
    ]);
    const agentById = new Map(agentRows.map(agent => [agent.id, agent]));
    const sourceById = new Map(sources.map(source => [source.id, source]));
    const resolved: ResolvedWait[] = [];
    for (const wait of waits) {
      const agent = agentById.get(wait.agentId);
      if (!agent) continue;
      const source = wait.sourceRunId ? sourceById.get(wait.sourceRunId) : undefined;
      const [retry] = wait.kind === "scheduled_retry" ? await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, wait.id))) : [];
      const responsibleUserId = retry ? await deps.previewResponsibleUserId(retry) : wait.responsibleUserId;
      const provider = await resolveTaskProvider(db, { agent, issueId: wait.issueId, projectId: wait.projectId, responsibleUserId,
        readRoutineEnv: deps.readRoutineEnv });
      resolved.push({ ...wait, responsibleUserId, provider, key: providerLimitIdentityKey(provider.identity),
        limitedKey: providerLimitIdentityKey(readProviderLimitIdentity(source?.identity)),
        limitedAccount: readProviderLimitAccount(source?.identity), limitedAt: source?.limitedAt ?? null });
    }
    return resolved;
  }

  const isCheckable = (wait: ResolvedWait): wait is CheckableWait => wait.key !== null && wait.limitedKey !== null;

  const hasChangedAccount = ({ limitedAccount, provider }: ResolvedWait) =>
    limitedAccount !== null && provider.limitAccount !== null && limitedAccount !== provider.limitAccount;

  const currentLimit = (companyId: string, wait: ResolvedWait, runId?: string) => agentProviderLimitCooldown(db, {
    companyId, agentId: wait.agentId, runId, account: wait.provider.limitAccount, identity: wait.provider.identity, now: new Date() });

  async function holdLimitedUntil(companyId: string, actionId: string): Promise<Date | null> {
    const [hold] = await resolveWaits(companyId, (await findWaits(companyId)).filter(wait => wait.kind === "hold" && wait.id === actionId));
    return hold ? (await currentLimit(companyId, hold, hold.sourceRunId ?? undefined))?.resetAt ?? null : null;
  }

  async function latestAutomaticStart(companyId: string, wait: ResolvedWait): Promise<Date | null> {
    if (wait.kind !== "hold" || !wait.sourceRunId) return null;
    const reset = await readNativeUsageLimitReset(db, { id: wait.sourceRunId, companyId });
    const observedAt = reset?.observedAt ?? wait.limitedAt;
    return observedAt && providerLimitResumeDeadline(observedAt);
  }

  const sameWait = (a: LimitWait, b: LimitWait) => a.kind === b.kind && a.id === b.id && a.sourceRunId === b.sourceRunId;

  async function probeUsage(target: ResolvedWait): Promise<UsageProbe> {
    const { agent } = target.provider;
    const scopedEnv = target.provider.scopedEnv.map(scope => scope.env);
    try {
      const prepared = await harness.prepare(agent, { responsibleUserId: target.responsibleUserId ?? null, actorId: "provider-limit-check",
        environmentId: target.provider.environmentId, scopedEnv: target.provider.scopedEnv });
      const { environmentId, environment } = prepared;
      const beforeTest = async (selected: { grantId: string } | null) => {
        const account = selected ? managedProviderAccount(agent.companyId, selected.grantId)
          : prepared.binding ? null
          : await resolveProviderAccount(db, { agent, environmentId, environment, scopedEnv, responsibleUserId: target.responsibleUserId,
            usedSecrets: prepared.secretManifest });
        const used = providerLimitIdentityKey(providerLimitIdentity(account?.key, await resolveProviderModel(db, { agent, environmentId, environment, scopedEnv })));
        if (!used || used !== target.key) throw Object.assign(new Error("The provider account or model changed"), { code: "provider_account_changed" });
        const active = (await findWaits(agent.companyId)).filter(wait => sameWait(wait, target));
        if (!active.length) throw Object.assign(new Error("The task does not wait any more"), { code: "provider_wait_ended" });
        const [current] = await resolveWaits(agent.companyId, active);
        if (current?.key !== target.key) throw Object.assign(new Error("The provider account or model changed"), { code: "provider_account_changed" });
      };
      return await harness.run(agent, prepared, async result => classifyUsageProbe(result), { beforeTest, afterTest: async (result, input) => {
        const remote = input.executionTarget?.kind === "remote" ? input.executionTarget : null;
        if (result.status === "fail" || result.checks.some(isModelRequest) || input.config.managedAiRouting
          || input.config.homeMode === "preconfigured" || (remote?.transport === "sandbox" && remote.runnerTask)) return result;
        const cliType = agentHarnessType(agent.adapterType, input.config);
        if (cliType === agent.adapterType && !result.checks.some(check => check.code.endsWith("_engine_selected"))) return result;
        const cli = findActiveServerAdapter(cliType);
        return cli ? cli.testEnvironment({ ...input, adapterType: cliType, config: { ...input.config, engine: "cli" } }) : result;
      } });
    } catch (error) {
      logger.warn({ err: error, agentId: agent.id }, "provider usage check did not finish");
      const code = (error as { code?: unknown } | null)?.code;
      return { outcome: "failed", reason: describeProbeError(error),
        ...(code === "provider_account_changed" ? { notSent: "account_changed" } : code === "provider_wait_ended" ? { notSent: "wait_ended" } : {}) };
    }
  }

  async function probeGroup(companyId: string, key: string, waits: CheckableWait[]): Promise<{ probe: UsageProbe | null; changed: ResolvedWait[]; waiting: number }> {
    const changed: ResolvedWait[] = [];
    let remaining = waits;
    for (;;) {
      let current: ResolvedWait[];
      try {
        const active = await findWaits(companyId);
        current = await resolveWaits(companyId, remaining.flatMap(wait => active.find(item => sameWait(item, wait)) ?? []));
      } catch (error) {
        logger.warn({ err: error, companyId }, "provider limit waits could not be read again");
        return { probe: { outcome: "failed", reason: describeProbeError(error) }, changed, waiting: remaining.length };
      }
      const same = current.filter(isCheckable).filter(wait => wait.key === key);
      changed.push(...current.filter(wait => !same.some(item => sameWait(item, wait))));
      const [next, ...rest] = same;
      if (!next) return { probe: null, changed, waiting: 0 };
      const probe = await probeUsage(next);
      if (probe.outcome !== "failed" || !probe.notSent) return { probe, changed, waiting: same.length };
      if (probe.notSent === "account_changed") changed.push(next);
      remaining = rest;
    }
  }

  const hasStarted = (run: Pick<HeartbeatRun, "status" | "startedAt">) => ["queued", "running"].includes(run.status)
    || (run.startedAt !== null && !["scheduled_retry", "cancelled"].includes(run.status));

  async function startScheduledRetry(companyId: string, runId: string, actor: Actor): Promise<boolean> {
    const [scheduled] = await db.select({ run: heartbeatRuns, agentName: agents.name }).from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
    if (!scheduled) return false;
    if (scheduled.run.status !== "scheduled_retry") return hasStarted(scheduled.run);
    const now = new Date();
    const gate = await deps.runDispatch.evaluateScheduledRetryGate({ runId, companyId, now,
      retryReasonOverride: scheduled.run.scheduledRetryReason ?? "" });
    if (!gate.allowed) return false;
    const advanced = await deps.advanceScheduledRetry(scheduled, { actor, now });
    if (advanced?.promotion.outcome === "promoted") return true;
    const [current] = await db.select({ status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
    return Boolean(current && hasStarted(current));
  }

  async function resumeWait(companyId: string, wait: ResolvedWait, reason: ResumeReason, actor: Actor, since: Date, prepareChatRetry?: PrepareChatRetry): Promise<ResumeResult> {
    const settled = (started: boolean): ResumeResult => started ? "started" : "stopped";
    if (wait.kind === "scheduled_retry") return settled(await startScheduledRetry(companyId, wait.id, actor));
    if (!await deps.canStartWork(wait.provider.agent, wait.issueId)) return "stopped";
    if (wait.kind === "monitor") {
      if (!wait.sourceRunId) return "stopped";
      const successors = and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, wait.sourceRunId));
      const earlier = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(successors, notInArray(heartbeatRuns.status, ["scheduled_retry", "queued", "running"]), lt(heartbeatRuns.createdAt, since)));
      let refused: unknown;
      const triggered = await deps.triggerIssueMonitor(wait.id, { ...actor, now: new Date(), expectedQuotaSourceRunId: wait.sourceRunId })
        .catch((error: unknown) => {
          if (!(error instanceof HttpError) || error.status !== 409) throw error;
          refused = error;
          return null;
        });
      if (triggered && triggered.outcome !== "triggered") return "stopped";
      const [successor] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(successors,
        refused ? gte(heartbeatRuns.createdAt, since)
          : earlier.length ? notInArray(heartbeatRuns.id, earlier.map(run => run.id)) : undefined)).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
      if (refused && !successor) throw refused;
      return settled(Boolean(successor && await startScheduledRetry(companyId, successor.id, actor)));
    }
    const requested = await requestProviderLimitResumeRetry(db, { companyId, actionId: wait.id, prepareChatRetry, beforeReset: reason });
    if (!requested.requested) return "stopped";
    await deps.resumeTaskRetry(companyId, requested.requestId).catch((error: unknown) =>
      logger.warn({ err: error, actionId: wait.id }, "provider limit Retry remains queued"));
    const [retry] = await db.select({ status: agentWakeupRequests.status, runStatus: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt })
      .from(agentWakeupRequests).leftJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, agentWakeupRequests.runId)))
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.id, requested.requestId)));
    if (retry?.runStatus) return settled(hasStarted({ status: retry.runStatus, startedAt: retry.startedAt }));
    return retry && ["queued", "claimed", "deferred_issue_execution"].includes(retry.status) ? "pending" : "stopped";
  }

  async function resumeWaits(companyId: string, waits: ResolvedWait[], reason: ResumeReason, actor: Actor, since: Date, prepareChatRetry?: PrepareChatRetry) {
    const limits: number[] = [];
    const counts = { started: 0, pending: 0, stopped: 0, failed: 0 };
    const order = { monitor: 0, scheduled_retry: 1, hold: 2, evidence: 3 };
    for (const wait of [...waits].sort((a, b) => order[a.kind] - order[b.kind])) {
      const result = await (async () => {
        const [current] = await resolveWaits(companyId, [wait]);
        if (!current || current.key !== wait.key || current.provider.limitAccount !== wait.provider.limitAccount) return "stopped";
        const latest = reason === "account_changed" ? await latestAutomaticStart(companyId, current) : null;
        if (latest && new Date() > latest) return "stopped";
        const limit = await currentLimit(companyId, current);
        if (limit) {
          if (!latest || limit.resetAt <= latest) limits.push(limit.resetAt.getTime());
          return "stopped";
        }
        return resumeWait(companyId, current, reason, actor, since, prepareChatRetry);
      })()
        .catch((error: unknown) => {
          logger.warn({ err: error, waitKind: wait.kind, waitId: wait.id }, "provider limit wait could not resume");
          return error instanceof HttpError && error.status < 500 && !isRetryableHttpError(error) ? "stopped" as const : "failed" as const;
        });
      counts[result] += 1;
    }
    return { ...counts, limitedUntil: limits.length ? new Date(Math.min(...limits)) : null };
  }

  async function confirmUsage(companyId: string, key: string, confirmedAt: Date) {
    const waits = await findWaits(companyId);
    const idle = await findIdleEvidence(companyId, new Set(waits.map(wait => wait.agentId)), confirmedAt);
    const covered = (await resolveWaits(companyId, [...waits, ...idle])).filter(wait => wait.key === key || wait.limitedKey === key);
    await recordProviderUsageConfirmed(db, { companyId, confirmedAt, identityKey: key, agentIds: covered.map(wait => wait.agentId) });
    const waiting = covered.filter(isCheckable).filter(wait => wait.kind !== "evidence" && wait.key === key);
    const isLater = (wait: CheckableWait) => wait.limitedAt !== null && wait.limitedAt > confirmedAt;
    return { confirmed: waiting.filter(wait => !isLater(wait)), later: waiting.filter(isLater) };
  }

  const nothingWaiting: ProviderLimitCheckResult = { outcome: "nothing_waiting", resumed: 0, keptWaiting: 0,
    message: "No work is waiting for a provider usage limit here." };

  async function runCheck(companyId: string, target: ResolvedWait, groups: WaitGroup[], unverified: number,
    input: { actor: Actor; prepareChatRetry?: PrepareChatRetry }): Promise<ProviderLimitCheckResult> {
    const tasks = (count: number) => `${count} ${count === 1 ? "task" : "tasks"}`;
    const keeps = (count: number) => `${tasks(count)} ${count === 1 ? "keeps" : "keep"} waiting because`;
    const notes: string[] = [];
    const outcomes = new Set<UsageProbe["outcome"]>();
    const moved: Array<{ model: string; changed: ResolvedWait[] }> = [];
    const handled: ResolvedWait[] = [];
    let resumed = 0, pending = 0, controlled = 0, failed = 0, limited = 0, reason = "";
    let keptWaiting = unverified;
    for (const { model, waits } of groups) {
      const [first] = waits;
      if (!first) continue;
      const startedAt = new Date();
      const { probe, changed, waiting } = await probeGroup(companyId, first.key, waits);
      moved.push({ model, changed });
      if (!probe) {
        if (changed.length) {
          outcomes.add("failed");
          reason ||= PROBE_FAILURES.provider_account_changed!;
        }
        continue;
      }
      outcomes.add(probe.outcome);
      if (probe.outcome === "available") {
        const settled = await resumeInTurn(companyId, async () => {
          const saved = await confirmUsage(companyId, first.key, startedAt).catch((error: unknown) => {
            logger.warn({ err: error, companyId }, "provider usage confirmation was not saved");
            return null;
          });
          return saved && { saved, result: await resumeWaits(companyId, saved.confirmed, "usage_confirmed", input.actor, startedAt, input.prepareChatRetry) };
        });
        if (!settled) {
          limited += waiting;
          notes.push(`${keeps(waiting)} CorpForge could not save the result of the check for ${describeProviderModel(model)}.`);
          continue;
        }
        const { saved, result } = settled;
        handled.push(...saved.confirmed, ...saved.later);
        limited += saved.later.length;
        if (saved.later.length) notes.push(`${keeps(saved.later.length)} the provider reported a usage limit after the check started.`);
        resumed += result.started;
        pending += result.pending;
        controlled += result.stopped;
        failed += result.failed;
        continue;
      }
      limited += waiting;
      if (probe.outcome === "failed") {
        reason ||= probe.reason;
        notes.push(`${keeps(waiting)} CorpForge could not check the usage limit for ${describeProviderModel(model)}: ${probe.reason}.`);
      } else notes.push(`${keeps(waiting)} the provider still reports a usage limit for ${describeProviderModel(model)}.`);
    }
    for (const { model, changed } of moved) {
      const kept = changed.filter(wait => !handled.some(item => sameWait(item, wait))).length;
      if (!kept) continue;
      limited += kept;
      notes.push(`${keeps(kept)} CorpForge could not check the usage limit for ${describeProviderModel(model)}: ${PROBE_FAILURES.provider_account_changed}.`);
    }
    keptWaiting += pending + controlled + failed + limited;
    if (!outcomes.size && !keptWaiting) return nothingWaiting;
    const unverifiedNote = unverified
      ? `${tasks(unverified)} ${unverified === 1 ? "keeps its" : "keep their"} scheduled time because an earlier version of CorpForge saved the limit, or because CorpForge could not identify the account or the model.` : "";
    const join = (...parts: string[]) => parts.filter(Boolean).join(" ");
    if (outcomes.has("available")) {
      return { outcome: "usage_available", resumed, keptWaiting, message: join(
        "Usage is available.", resumed ? `CorpForge resumed ${tasks(resumed)} that waited for this account.` : "",
        pending ? `CorpForge accepted the Retry of ${tasks(pending)}, but ${pending === 1 ? "its" : "their"} work has not started yet.` : "",
        failed ? `CorpForge could not start ${tasks(failed)} because of an error.` : "",
        controlled ? `${tasks(controlled)} did not start because another control still applies.` : "", ...notes, unverifiedNote) };
    }
    const unchanged = "Nothing was started and the scheduled time did not change.";
    const mixed = outcomes.size > 1 ? notes : [];
    return outcomes.has("limited")
      ? { outcome: "still_limited", resumed, keptWaiting, message: join(
        mixed.length ? "" : "The provider still reports a usage limit for this account.", ...mixed, unchanged) }
      : { outcome: "check_failed", resumed, keptWaiting, message: join(
        reason ? `CorpForge could not check the usage limit: ${reason}.` : unverifiedNote, unchanged) };
  }

  async function checkProviderLimit(input: {
    companyId: string; agentId?: string; issueId?: string; actor: Actor; prepareChatRetry?: PrepareChatRetry;
  }): Promise<ProviderLimitCheckResult> {
    const { companyId } = input;
    const waits = await resolveWaits(companyId, (await findWaits(companyId))
      .sort((a, b) => (a.resetAt?.getTime() ?? 0) - (b.resetAt?.getTime() ?? 0)));
    const candidates = waits.filter(wait => input.issueId ? wait.issueId === input.issueId : wait.agentId === input.agentId);
    const target = candidates.find(isCheckable) ?? candidates[0];
    if (!target) {
      return nothingWaiting;
    }
    const accountKey = target.provider.account?.key;
    const active = accountKey ? activeChecks.get(accountKey) : undefined;
    if (active) return active;
    if (!accountKey && parseObject(parseObject(target.provider.agent.runtimeConfig).aiConnection).mode === "router") {
      return { outcome: "check_failed", resumed: 0, keptWaiting: candidates.length,
        message: `CorpForge could not check the usage limit: ${PROBE_FAILURES.ai_connection_pool_selects_account}. Nothing was started and the scheduled time did not change.` };
    }
    const sameAccount = accountKey ? waits.filter(wait => wait.provider.account?.key === accountKey) : candidates;
    const groups = new Map<string, WaitGroup>();
    for (const wait of [target, ...sameAccount.filter(item => item !== target)]) {
      if (!isCheckable(wait)) continue;
      const group = groups.get(wait.key) ?? { model: wait.provider.identity!.model, waits: [] };
      group.waits.push(wait);
      groups.set(wait.key, group);
    }
    const check = runCheck(companyId, target, [...groups.values()], sameAccount.filter(wait => !isCheckable(wait)).length, input);
    if (!accountKey) return check;
    const tracked = check.finally(() => { activeChecks.delete(accountKey); });
    activeChecks.set(accountKey, tracked);
    return tracked;
  }

  const listConfirmedCompanies = async (companyId?: string) => (await db.select({ id: companies.id }).from(companies).where(and(
    companyId ? eq(companies.id, companyId) : undefined,
    or(
      exists(db.select({ id: agentRuntimeState.agentId }).from(agentRuntimeState)
        .where(and(eq(agentRuntimeState.companyId, companies.id), hasProviderUsageConfirmation))),
      exists(db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companies.id), eq(heartbeatRuns.status, "scheduled_retry")))),
      exists(db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, companies.id), isNotNull(issues.monitorNextCheckAt),
        sql`${issues.executionPolicy} #>> '{monitor,serviceName}' = ${PROVIDER_QUOTA_MONITOR_SERVICE_NAME}`))),
      exists(db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, companies.id),
        eq(issueRecoveryActions.status, "active"), eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT_CAUSE)))),
    )))).map(row => row.id);

  const resumeConfirmed = (companyId: string, prepareChatRetry?: PrepareChatRetry) =>
    resumeInTurn(companyId, () => resumeConfirmedWaits(companyId, prepareChatRetry));

  async function resumeConfirmedWaits(companyId: string, prepareChatRetry?: PrepareChatRetry) {
    const startedAt = new Date();
    const actor: Actor = { actorType: "system", actorId: "provider-limit-recovery" };
    const confirmations = await companyProviderUsageConfirmations(db, companyId);
    const cutoff = await deps.worktreeExecutionCutoff();
    const waits = (await resolveWaits(companyId, await findWaits(companyId))).filter(wait => wait.limitedAt && (!cutoff || wait.limitedAt >= cutoff));
    const isConfirmed = (wait: ResolvedWait) => isCheckable(wait) && (confirmations[wait.key] ?? 0) >= wait.limitedAt!.getTime();
    const confirmed = await resumeWaits(companyId, waits.filter(wait => isConfirmed(wait) && !hasChangedAccount(wait)), "usage_confirmed", actor, startedAt, prepareChatRetry);
    const moved = await resumeWaits(companyId, waits.filter(hasChangedAccount), "account_changed", actor, startedAt, prepareChatRetry);
    return { failed: confirmed.failed + moved.failed, limitedUntil: moved.limitedUntil };
  }

  async function agentProviderLimitWait(companyId: string, agentId: string): Promise<AgentProviderLimitWait> {
    const waits = (await findWaits(companyId)).filter(wait => wait.agentId === agentId);
    const resets = waits.flatMap(wait => wait.resetAt ? [wait.resetAt.getTime()] : []);
    return { waiting: waits.length, resetAt: resets.length ? new Date(Math.min(...resets)).toISOString() : null };
  }

  return { checkProviderLimit, agentProviderLimitWait, listConfirmedCompanies, resumeConfirmed, holdLimitedUntil };
}
