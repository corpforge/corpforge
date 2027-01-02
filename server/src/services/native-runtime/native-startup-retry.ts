import { createHash } from "node:crypto";
import { and, eq, gte, inArray, isNotNull, isNull, ne, not, or, sql } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@corpforge/db";
import { readProviderFailure, type ProviderFailure } from "@corpforge/shared";
import { logger } from "../../middleware/logger.js";
import { companyProviderUsageConfirmations } from "../agent-provider-rate-limits.js";
import { PROVIDER_LIMIT_IDENTITY_KEY, providerLimitIdentityKey, readProviderLimitAccount, readProviderLimitIdentity, type ProviderLimitIdentity } from "../provider-limit-identity.js";
import { infrastructureRetryDelayMs, PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "../system-recovery-state.js";
import { parseProviderQuotaClockReset } from "../provider-quota-reset.js";

/** Categories that report an exhausted account or request allowance. */
export const PROVIDER_LIMIT_CATEGORIES = ["rate_limit", "quota_exhausted"];
/** Run errors that record an exhausted allowance without a typed provider failure. */
export const PROVIDER_LIMIT_ERROR_CODES = ["native_provider_usage_limit", "provider_quota"];
/** Limit evidence older than this is ignored, and no limit holds a retry longer. */
export const NATIVE_PROVIDER_LIMIT_WINDOW_MS = 24 * 60 * 60_000;

type ProviderLimitEvidence = { resetAt: number; resetReported: boolean; category: string; sourceRunId: string | null };

function limitEvidence(failure: ProviderFailure | null, observedAt: Date, sourceRunId: string | null): ProviderLimitEvidence | null {
  if (!failure || !PROVIDER_LIMIT_CATEGORIES.includes(failure.category)) return null;
  const retryAt = failure.retryAt ? Date.parse(failure.retryAt) : Number.NaN;
  if (Number.isFinite(retryAt)) return { resetAt: retryAt, resetReported: true, category: failure.category, sourceRunId };
  // ACP harnesses report the reset only in the provider's own wording.
  const clockReset = parseProviderQuotaClockReset(failure.message, observedAt);
  return clockReset
    ? { resetAt: clockReset.getTime(), resetReported: true, category: failure.category, sourceRunId }
    : { resetAt: observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS, resetReported: false, category: failure.category, sourceRunId };
}

export type AgentProviderLimitCooldown = {
  /** When the agent's provider allowance is expected to return. */
  resetAt: Date;
  /** False when no reset was reported and the default cooldown applies. */
  resetReported: boolean;
  category: string;
  /** The run whose failure recorded the latest reset. */
  sourceRunId: string | null;
};

type ProviderLimitEvidenceScope = Pick<Parameters<typeof agentProviderLimitCooldown>[1], "companyId" | "agentId" | "runId" | "now">;

const recordedIdentity = sql<unknown>`${heartbeatRuns.contextSnapshot} -> '${sql.raw(PROVIDER_LIMIT_IDENTITY_KEY)}'`;
const recordedAccount = sql<string | null>`${heartbeatRuns.contextSnapshot} #>> '{${sql.raw(PROVIDER_LIMIT_IDENTITY_KEY)},account}'`;
const recordedModel = sql<string | null>`${heartbeatRuns.contextSnapshot} #>> '{${sql.raw(PROVIDER_LIMIT_IDENTITY_KEY)},model}'`;
const observedAt = sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`;

const recentCompanyRuns = (db: Db, { companyId, runId, now }: ProviderLimitEvidenceScope) => and(
  eq(heartbeatRuns.companyId, companyId),
  inArray(heartbeatRuns.agentId, db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId))),
  gte(heartbeatRuns.startedAt, new Date(now.getTime() - NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
  runId ? ne(heartbeatRuns.id, runId) : undefined,
);
const reportedProviderLimit = () => and(
  ne(heartbeatRuns.status, "succeeded"),
  or(
    inArray(heartbeatRuns.errorCode, PROVIDER_LIMIT_ERROR_CODES),
    inArray(sql<string>`${heartbeatRuns.resultJson} #>> '{providerFailure,category}'`, PROVIDER_LIMIT_CATEGORIES),
  ),
);

const reportedReset = sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerFailure,retryAt}'`;
const retryNotBefore = sql<string | null>`${heartbeatRuns.resultJson} ->> 'retryNotBefore'`;
const hasProviderFailure = sql`jsonb_typeof(${heartbeatRuns.resultJson} -> 'providerFailure') = 'object'`;
const resetEnded = (now: Date) => {
  const ended = (reset: typeof reportedReset) =>
    sql`(${reset} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$' and ${reset} collate "C" <= ${now.toISOString()})`;
  return sql`coalesce(case when ${hasProviderFailure}
    then ${ended(reportedReset)} and (${retryNotBefore} is null or ${ended(retryNotBefore)})
    else ${ended(retryNotBefore)} end, false)`;
};

export async function hasRecentProviderLimit(db: Db, scope: ProviderLimitEvidenceScope): Promise<boolean> {
  const [limited] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    recentCompanyRuns(db, scope), reportedProviderLimit(),
    or(eq(heartbeatRuns.agentId, scope.agentId), isNotNull(recordedModel)))).limit(1);
  return Boolean(limited);
}

/**
 * The latest known provider limit for this agent, from the current failure or
 * from the recent runs of its account. A later successful run clears older evidence.
 */
export async function agentProviderLimitCooldown(db: Db, input: {
  companyId: string;
  agentId: string;
  /** Excluded from the evidence; the caller supplies its own failure. */
  runId?: string;
  failure?: ProviderFailure | null;
  account?: string | null;
  identity?: ProviderLimitIdentity | null;
  now: Date;
}): Promise<AgentProviderLimitCooldown | null> {
  const now = input.now.getTime();
  const account = input.identity?.account ?? input.account ?? null;
  const ownRun = eq(heartbeatRuns.agentId, input.agentId);
  let latest = limitEvidence(input.failure ?? null, input.now, input.runId ?? null);
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      errorCode: heartbeatRuns.errorCode,
      observedAt: sql<Date>`${observedAt}`.mapWith(heartbeatRuns.updatedAt),
      providerFailure: sql<unknown>`${heartbeatRuns.resultJson} -> 'providerFailure'`,
      retryNotBefore,
      identity: recordedIdentity,
    })
    .from(heartbeatRuns)
    .where(and(
      recentCompanyRuns(db, input),
      reportedProviderLimit(),
      not(resetEnded(input.now)),
      or(
        account ? and(ownRun, or(isNull(recordedAccount), eq(recordedAccount, account))) : ownRun,
        input.identity ? and(eq(recordedAccount, input.identity.account), eq(recordedModel, input.identity.model)) : undefined,
      ),
    ));
  const limitedAccounts = [...new Set(rows.flatMap(row => readProviderLimitAccount(row.identity) ?? []))];
  const successes = rows.length ? await db.select({ agentId: heartbeatRuns.agentId, identity: recordedIdentity,
    startedAt: sql<Date>`max(${heartbeatRuns.startedAt})`.mapWith(heartbeatRuns.startedAt),
    finishedAt: sql<Date>`max(${observedAt})`.mapWith(heartbeatRuns.updatedAt) })
    .from(heartbeatRuns).where(and(recentCompanyRuns(db, input), eq(heartbeatRuns.status, "succeeded"),
      or(ownRun, limitedAccounts.length ? inArray(recordedAccount, limitedAccounts) : undefined)))
    .groupBy(heartbeatRuns.agentId, sql`2`) : [];
  const usageConfirmedAt = rows.length ? await companyProviderUsageConfirmations(db, input.companyId) : {};
  const currentKey = providerLimitIdentityKey(input.identity);
  for (const row of rows) {
    const limitedKey = providerLimitIdentityKey(readProviderLimitIdentity(row.identity));
    const limitedAccount = readProviderLimitAccount(row.identity);
    const observed = row.observedAt.getTime();
    const relevant = (key: string | null) => key !== null && (key === limitedKey || key === currentKey);
    // The provider accepted work after this point, so its allowance was restored.
    if (successes.some(success => {
      const sameAgent = success.agentId === row.agentId;
      if ((sameAgent ? success.finishedAt : success.startedAt).getTime() < observed) return false;
      if (limitedKey === null) return sameAgent && (limitedAccount === null || readProviderLimitAccount(success.identity) === limitedAccount);
      return relevant(providerLimitIdentityKey(readProviderLimitIdentity(success.identity)));
    })) continue;
    if (limitedKey && Object.entries(usageConfirmedAt).some(([key, at]) => relevant(key) && at >= observed)) continue;
    let recorded = limitEvidence(readProviderFailure(row.providerFailure), row.observedAt, row.id);
    if (recorded === null && PROVIDER_LIMIT_ERROR_CODES.includes(row.errorCode ?? "")) {
      const reset = row.retryNotBefore ? Date.parse(row.retryNotBefore) : Number.NaN;
      recorded = Number.isFinite(reset)
        ? { resetAt: reset, resetReported: true, category: "quota_exhausted", sourceRunId: row.id }
        : { resetAt: row.observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS, resetReported: false, category: "quota_exhausted", sourceRunId: row.id };
    }
    if (recorded && (!latest || recorded.resetAt > latest.resetAt)) latest = recorded;
  }
  if (!latest || latest.resetAt <= now) return null;
  return {
    resetAt: new Date(Math.min(latest.resetAt, now + NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
    resetReported: latest.resetReported,
    category: latest.category,
    sourceRunId: latest.sourceRunId,
  };
}

/**
 * Schedules a same-run bootstrap retry after a failure that provably came
 * before provider work. The attempt budget stays with the coordinator; this
 * adds exponential backoff and waits out a known provider limit.
 */
export async function planNativeStartupRetry(input: {
  db: Db;
  binding: { companyId: string; agentId: string; runId: string };
  attempt: number;
  retryable: boolean;
  failure: ProviderFailure | null;
  now: Date;
}): Promise<{ nextAttemptAt: Date | null; providerCooldownAt: Date | null }> {
  // Limit evidence only refines the schedule. A failed read must not stop the
  // failure from settling, so the retry falls back to plain backoff.
  const providerCooldownAt = await input.db.select({
    identity: recordedIdentity,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.binding.companyId), eq(heartbeatRuns.id, input.binding.runId),
  )).then(([run]) => agentProviderLimitCooldown(input.db, {
    companyId: input.binding.companyId,
    agentId: input.binding.agentId,
    runId: input.binding.runId,
    failure: input.failure,
    account: readProviderLimitAccount(run?.identity),
    identity: readProviderLimitIdentity(run?.identity),
    now: input.now,
  })).then((cooldown) => cooldown?.resetAt ?? null, (error: unknown) => {
    logger.warn({ err: error, runId: input.binding.runId }, "native provider limit evidence unavailable");
    return null;
  });
  if (!input.retryable) return { nextAttemptAt: null, providerCooldownAt };
  // Persisted with the failure, so a restart keeps the same jitter.
  const sample = createHash("sha256").update(`${input.binding.runId}:${input.attempt}`)
    .digest().readUInt32BE(0) / 0xffffffff;
  const from = Math.max(input.now.getTime(), providerCooldownAt?.getTime() ?? 0);
  return {
    nextAttemptAt: new Date(from + infrastructureRetryDelayMs(input.attempt, sample)),
    providerCooldownAt,
  };
}

export function nativeStartupRetryExhaustedAction(attempts: number, providerCooldownAt: Date | null) {
  return `Provider startup failed on ${attempts} attempts before any provider work began. Automatic retries are stopped.${
    providerCooldownAt ? ` The provider usage limit for this agent's account is expected to reset at ${providerCooldownAt.toISOString()}.` : ""
  } Check the agent's AI connection and provider usage, then retry the task.`;
}

export function nativeStartupRetryWait(providerCooldownAt: Date | null) {
  return providerCooldownAt ? ` after the provider usage limit resets at ${providerCooldownAt.toISOString()}` : "";
}
