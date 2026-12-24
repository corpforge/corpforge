import { describe, expect, it } from "vitest";
import {
  computeProviderConnectionRetrySchedule,
  isProviderConnectionFailure,
  isProviderConnectionWaitRun,
  PROVIDER_CONNECTION_RETRY,
  PROVIDER_CONNECTION_RETRY_DELAYS_MS,
} from "./provider-connection-wait.js";

const now = new Date("2026-12-22T20:08:00.000Z");

describe("provider connection wait schedule", () => {
  it("starts quickly, never gets shorter and ends after about twelve hours", () => {
    expect(PROVIDER_CONNECTION_RETRY_DELAYS_MS[0]).toBe(30_000);
    PROVIDER_CONNECTION_RETRY_DELAYS_MS.reduce((previous, delay) => {
      expect(delay).toBeGreaterThanOrEqual(previous);
      return delay;
    });
    expect(Math.max(...PROVIDER_CONNECTION_RETRY_DELAYS_MS)).toBe(30 * 60_000);
    const hours = PROVIDER_CONNECTION_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0) / 3_600_000;
    expect(hours).toBeGreaterThanOrEqual(12);
    expect(hours).toBeLessThan(12.5);
  });

  it("returns no schedule after the last attempt", () => {
    const { maxAttempts } = PROVIDER_CONNECTION_RETRY;
    expect(computeProviderConnectionRetrySchedule(1, now)?.dueAt.toISOString()).toBe("2026-12-22T20:08:30.000Z");
    expect(computeProviderConnectionRetrySchedule(maxAttempts, now)).toMatchObject({ attempt: maxAttempts, maxAttempts });
    expect(computeProviderConnectionRetrySchedule(maxAttempts + 1, now)).toBeNull();
  });
});

describe("provider connection wait runs", () => {
  it("reads only the family the adapter reported", () => {
    expect(isProviderConnectionFailure({ status: "failed", resultJson: { errorFamily: "network_unavailable" } })).toBe(true);
    expect(isProviderConnectionFailure({ status: "failed", resultJson: { summary: "connect ECONNREFUSED" } })).toBe(false);
    expect(isProviderConnectionFailure({ status: "succeeded", resultJson: { errorFamily: "network_unavailable" } })).toBe(false);
    expect(isProviderConnectionFailure(null)).toBe(false);
  });

  it("recognizes a wait that was cancelled before it started", () => {
    expect(isProviderConnectionWaitRun({ status: "cancelled", scheduledRetryReason: "provider_connection_wait" })).toBe(true);
    expect(isProviderConnectionWaitRun({ status: "cancelled", contextSnapshot: { retryReason: "provider_connection_wait" } })).toBe(true);
    expect(isProviderConnectionWaitRun({ status: "cancelled", scheduledRetryReason: "transient_failure" })).toBe(false);
  });
});
