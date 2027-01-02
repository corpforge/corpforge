import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "./constants.js";
import { readProviderFailure } from "./provider-failure.generated.js";

export const NATIVE_PROVIDER_USAGE_LIMIT_CAUSE = "native_provider_usage_limit";

export function isProviderUsageLimitFailure(value: unknown): boolean {
  const category = readProviderFailure(value)?.category;
  return category === "rate_limit" || category === "quota_exhausted";
}

export type ScheduledRetryWaitKind = "provider_limit" | "activity_hours";

export interface ScheduledRetryHold {
  retryOfRunId: string;
  wakeReason: string;
}

export function readScheduledRetryHold(value: unknown): ScheduledRetryHold | null {
  if (!value || typeof value !== "object") return null;
  const { retryOfRunId, wakeReason } = value as Record<string, unknown>;
  return typeof retryOfRunId === "string" && retryOfRunId && typeof wakeReason === "string" && wakeReason
    ? { retryOfRunId, wakeReason } : null;
}

export function scheduledRetryWaitKind(run: {
  scheduledRetryReason: string | null | undefined;
  retryOfRunId: string | null | undefined;
  scheduledRetryHold: unknown;
  wakeReason: unknown;
  errorFamily: unknown;
}): ScheduledRetryWaitKind | null {
  const poolWait = run.scheduledRetryReason === "ai_connection_pool_wait";
  const hold = poolWait ? readScheduledRetryHold(run.scheduledRetryHold) : null;
  const wakeReason = hold && hold.retryOfRunId === run.retryOfRunId ? hold.wakeReason : run.wakeReason;
  if (wakeReason === "activity_hours_retry") return "activity_hours";
  if (poolWait) return wakeReason === "provider_limit_retry" ? "provider_limit" : null;
  if (run.scheduledRetryReason === "provider_quota_recovery") return "provider_limit";
  return run.scheduledRetryReason === "transient_failure" && run.errorFamily === "provider_quota" ? "provider_limit" : null;
}

export type ProviderLimitCheckOutcome = "usage_available" | "still_limited" | "check_failed" | "nothing_waiting";

export interface ProviderLimitCheckResult {
  outcome: ProviderLimitCheckOutcome;
  message: string;
  resumed: number;
  keptWaiting: number;
}

export interface AgentProviderLimitWait {
  waiting: number;
  resetAt: string | null;
}

type ProviderLimitWaitIssue = {
  status?: string | null;
  scheduledRetry?: { status: string; waitKind?: ScheduledRetryWaitKind | null } | null;
  executionPolicy?: { monitor?: { serviceName?: string | null } | null } | null;
  activeRecoveryAction?: { cause: string; status?: string } | null;
};

export function issueProviderLimitWait(issue: ProviderLimitWaitIssue): "scheduled_retry" | "monitor" | "hold" | null {
  if (issue.status === "done" || issue.status === "cancelled") return null;
  if (issue.scheduledRetry?.status === "scheduled_retry" && issue.scheduledRetry.waitKind === "provider_limit") return "scheduled_retry";
  if (issue.executionPolicy?.monitor?.serviceName === PROVIDER_QUOTA_MONITOR_SERVICE_NAME) {
    return issue.status === "blocked" ? null : "monitor";
  }
  return issue.activeRecoveryAction?.cause === NATIVE_PROVIDER_USAGE_LIMIT_CAUSE ? "hold" : null;
}
