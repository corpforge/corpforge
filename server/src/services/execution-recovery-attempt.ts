import { RUNNER_REVISION_WAIT_RETRY_REASON } from "./runner-revision-mismatch.js";
import { STORAGE_UNAVAILABLE_WAIT_RETRY_REASON } from "../storage/storage-unavailable.js";
import { PROVIDER_CONNECTION_WAIT_RETRY_REASON } from "./provider-connection-wait.js";
import {
  isServerOutageInterruption,
  REQUESTED_SHUTDOWN_PREPARATION_RETRY_REASON,
  REQUESTED_SHUTDOWN_RETRY_REASON,
  SERVER_OUTAGE_RETRY_MAX_ATTEMPTS,
  SERVER_OUTAGE_RETRY_REASON,
} from "./server-shutdown-cause.js";
import { PROVIDER_ATTEMPT_CREDIT_GENERATION_LIMIT } from "./native-runtime/provider-attempt-outcome.js";

/**
 * A preparation that a restart interrupted before any provider work started
 * (its certificate records `providerWorkStarted: false`) spent no provider
 * work, so it never charges the failure budget (durable-ownership plan,
 * section F). Its own counter keeps a crash loop bounded, at the same limit
 * as the native controller-generation cap.
 */
export const INTERRUPTED_PREPARATION_RETRY_REASON = "interrupted_preparation";
export const INTERRUPTED_PREPARATION_RETRY_MAX_ATTEMPTS = PROVIDER_ATTEMPT_CREDIT_GENERATION_LIMIT;

/** Retry lanes that keep their own counter and never spend failures. */
const UNCHARGED_RETRY_LANES: ReadonlySet<string> = new Set([
  "workspace_busy", "ai_connection_busy", "ai_connection_pool_wait", RUNNER_REVISION_WAIT_RETRY_REASON,
  INTERRUPTED_PREPARATION_RETRY_REASON, STORAGE_UNAVAILABLE_WAIT_RETRY_REASON, PROVIDER_CONNECTION_WAIT_RETRY_REASON,
  REQUESTED_SHUTDOWN_RETRY_REASON, REQUESTED_SHUTDOWN_PREPARATION_RETRY_REASON, SERVER_OUTAGE_RETRY_REASON,
  "agent_pause_lifted",
]);

type RetryRun = {
  scheduledRetryAttempt?: number | null;
  scheduledRetryReason?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
};

/** Server-owned counts for one automatic continuation chain. Repair slots live
 * in legacyDispositionEpisode and are never charged to either counter here. */
export interface ExecutionRetryAccounting {
  version: 1;
  failureRetries: number;
  maxTurnContinuations: number;
  /**
   * Interrupted-preparation retries in this chain. Saved with the chain, so a
   * wait retry in between never resets it. Omitted while zero.
   */
  interruptedPreparations?: number;
  /** Storage-outage waits in this chain, kept across intervening resource waits. Omitted while zero. */
  storageWaits?: number;
  connectionWaits?: number;
  serverOutages?: number;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function savedAccounting(run: RetryRun): ExecutionRetryAccounting | null {
  const value = run.contextSnapshot?.executionRetryAccounting;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const saved = value as Record<string, unknown>;
  const failureRetries = count(saved.failureRetries);
  const maxTurnContinuations = count(saved.maxTurnContinuations);
  if (saved.version !== 1 || failureRetries === null || maxTurnContinuations === null) return null;
  const interruptedPreparations = count(saved.interruptedPreparations) ?? 0;
  const storageWaits = count(saved.storageWaits) ?? 0;
  const connectionWaits = count(saved.connectionWaits) ?? 0;
  const serverOutages = count(saved.serverOutages) ?? 0;
  return { version: 1, failureRetries, maxTurnContinuations,
    ...(interruptedPreparations > 0 ? { interruptedPreparations } : {}),
    ...(storageWaits > 0 ? { storageWaits } : {}),
    ...(connectionWaits > 0 ? { connectionWaits } : {}),
    ...(serverOutages > 0 ? { serverOutages } : {}) };
}

function historicalFailureCount(run: RetryRun): number {
  if (run.scheduledRetryReason === "max_turns_continuation" || run.scheduledRetryReason === "issue_disposition_repair") return 0;
  if (run.scheduledRetryReason === "ai_connection_busy" || run.scheduledRetryReason === "ai_connection_pool_wait") {
    const saved = count(run.contextSnapshot?.failureRetriesBeforeAiConnectionWait);
    if (saved !== null) return saved;
  }
  if (run.scheduledRetryReason === "workspace_busy") {
    const saved = count(run.contextSnapshot?.failureRetriesBeforeWorkspaceWait);
    if (saved !== null) return saved;
  }
  // A provider quota wait resumes at the provider's reset; it spends no failure.
  const beforeQuotaWait = count(run.contextSnapshot?.failureRetriesBeforeProviderQuotaWait);
  if (beforeQuotaWait !== null) return beforeQuotaWait;
  // Historical ambiguous counters remain conservative rather than resetting.
  return count(run.scheduledRetryAttempt) ?? 0;
}

export function executionRetryAccounting(run: RetryRun): ExecutionRetryAccounting {
  const saved = savedAccounting(run);
  const reason = run.scheduledRetryReason ?? "";
  const nonFailureLane = reason === "max_turns_continuation" || reason === "issue_disposition_repair" || UNCHARGED_RETRY_LANES.has(reason);
  const interruptedPreparations = Math.max(saved?.interruptedPreparations ?? 0,
    reason === INTERRUPTED_PREPARATION_RETRY_REASON ? count(run.scheduledRetryAttempt) ?? 0 : 0);
  const storageWaits = Math.max(saved?.storageWaits ?? 0,
    reason === STORAGE_UNAVAILABLE_WAIT_RETRY_REASON ? count(run.scheduledRetryAttempt) ?? 0 : 0);
  const connectionWaits = Math.max(saved?.connectionWaits ?? 0,
    reason === PROVIDER_CONNECTION_WAIT_RETRY_REASON ? count(run.scheduledRetryAttempt) ?? 0 : 0);
  const serverOutages = Math.max(saved?.serverOutages ?? 0,
    reason === SERVER_OUTAGE_RETRY_REASON ? count(run.scheduledRetryAttempt) ?? 0 : 0);
  return {
    version: 1,
    failureRetries: Math.max(saved?.failureRetries ?? 0, saved && nonFailureLane ? 0 : historicalFailureCount(run)),
    maxTurnContinuations: Math.max(saved?.maxTurnContinuations ?? 0,
      run.scheduledRetryReason === "max_turns_continuation" ? count(run.scheduledRetryAttempt) ?? 0 : 0),
    ...(interruptedPreparations > 0 ? { interruptedPreparations } : {}),
    ...(storageWaits > 0 ? { storageWaits } : {}),
    ...(connectionWaits > 0 ? { connectionWaits } : {}),
    ...(serverOutages > 0 ? { serverOutages } : {}),
  };
}

/** Resource waits, repairs and productive continuations do not spend failures. */
export function executionFailureRetryCount(run: RetryRun): number {
  return executionRetryAccounting(run).failureRetries;
}

export function isServerOutageLimitReached(run: RetryRun & Parameters<typeof isServerOutageInterruption>[0]): boolean {
  return isServerOutageInterruption(run)
    && (executionRetryAccounting(run).serverOutages ?? 0) >= SERVER_OUTAGE_RETRY_MAX_ATTEMPTS;
}

export function accountingForQueuedRecovery(run: RetryRun & Parameters<typeof isServerOutageInterruption>[0]): ExecutionRetryAccounting {
  const accounting = executionRetryAccounting(run);
  return isServerOutageInterruption(run) ? { ...accounting, serverOutages: (accounting.serverOutages ?? 0) + 1 } : accounting;
}

export function executionRetryAttemptCount(run: RetryRun, reason: string): number {
  if (reason === INTERRUPTED_PREPARATION_RETRY_REASON) return executionRetryAccounting(run).interruptedPreparations ?? 0;
  if (reason === STORAGE_UNAVAILABLE_WAIT_RETRY_REASON) return executionRetryAccounting(run).storageWaits ?? 0;
  if (reason === PROVIDER_CONNECTION_WAIT_RETRY_REASON) return executionRetryAccounting(run).connectionWaits ?? 0;
  if (reason === SERVER_OUTAGE_RETRY_REASON) return executionRetryAccounting(run).serverOutages ?? 0;
  if (UNCHARGED_RETRY_LANES.has(reason)) {
    return run.scheduledRetryReason === reason ? count(run.scheduledRetryAttempt) ?? 0 : 0;
  }
  const accounting = executionRetryAccounting(run);
  return reason === "max_turns_continuation" ? accounting.maxTurnContinuations : accounting.failureRetries;
}

export function accountingForScheduledRetry(run: RetryRun, reason: string, attempt: number,
  options: { serverOutage?: boolean } = {}): ExecutionRetryAccounting {
  const accounting = executionRetryAccounting(run);
  if (options.serverOutage) accounting.serverOutages = (accounting.serverOutages ?? 0) + 1;
  if (reason === "max_turns_continuation") accounting.maxTurnContinuations = attempt;
  else if (reason === INTERRUPTED_PREPARATION_RETRY_REASON) accounting.interruptedPreparations = attempt;
  else if (reason === STORAGE_UNAVAILABLE_WAIT_RETRY_REASON) accounting.storageWaits = attempt;
  else if (reason === PROVIDER_CONNECTION_WAIT_RETRY_REASON) accounting.connectionWaits = attempt;
  else if (!UNCHARGED_RETRY_LANES.has(reason)) accounting.failureRetries = attempt;
  return accounting;
}
