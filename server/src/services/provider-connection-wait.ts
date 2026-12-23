import type { AdapterExecutionErrorFamily } from "@corpforge/adapter-utils";

export const PROVIDER_CONNECTION_FAILURE_FAMILY = "network_unavailable" satisfies AdapterExecutionErrorFamily;

export const PROVIDER_CONNECTION_WAIT_RETRY_REASON = "provider_connection_wait";

const MINUTE_MS = 60_000;

const RAMP_UP_DELAYS_MS = [0.5, 1, 2, 5, 10, 15].map((minutes) => minutes * MINUTE_MS);

export const PROVIDER_CONNECTION_RETRY_DELAYS_MS: readonly number[] = [
  ...RAMP_UP_DELAYS_MS,
  ...Array.from({ length: 23 }, () => 30 * MINUTE_MS),
];

export const PROVIDER_CONNECTION_RETRY = {
  retryReason: PROVIDER_CONNECTION_WAIT_RETRY_REASON,
  wakeReason: "provider_connection_retry",
  maxAttempts: PROVIDER_CONNECTION_RETRY_DELAYS_MS.length,
} as const;

export const PROVIDER_CONNECTION_WAIT_MESSAGE =
  "The last run was cut off by a network failure: CorpForge could not reach the AI provider. The task is not finished and continues automatically when the connection is back.";

export const PROVIDER_UNREACHABLE_NEXT_ACTION =
  "Check this computer's network, VPN, proxy and firewall, and the provider address configured for the agent. Then retry the task.";

export const PROVIDER_UNREACHABLE_REASON = "provider_unreachable";

export const PROVIDER_UNREACHABLE_MESSAGE =
  `CorpForge could not reach the AI provider and has stopped retrying after about 12 hours of attempts. ${PROVIDER_UNREACHABLE_NEXT_ACTION}`;

type ConnectionFailureRun = {
  status?: string | null;
  scheduledRetryReason?: string | null;
  contextSnapshot?: unknown;
  resultJson?: unknown;
};

function readField(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
}

export function isProviderConnectionFailure(run: ConnectionFailureRun | null | undefined): boolean {
  return run?.status === "failed" && readField(run.resultJson, "errorFamily") === PROVIDER_CONNECTION_FAILURE_FAMILY;
}

export function isProviderConnectionWaitRun(run: ConnectionFailureRun | null | undefined): boolean {
  return isProviderConnectionFailure(run) || (run?.status === "cancelled" &&
    (run.scheduledRetryReason ?? readField(run.contextSnapshot, "retryReason")) === PROVIDER_CONNECTION_WAIT_RETRY_REASON);
}

export function computeProviderConnectionRetrySchedule(attempt: number, now: Date) {
  const delayMs = PROVIDER_CONNECTION_RETRY_DELAYS_MS[attempt - 1];
  if (delayMs === undefined) return null;
  return {
    attempt,
    baseDelayMs: delayMs,
    delayMs,
    dueAt: new Date(now.getTime() + delayMs),
    maxAttempts: PROVIDER_CONNECTION_RETRY.maxAttempts,
  };
}
