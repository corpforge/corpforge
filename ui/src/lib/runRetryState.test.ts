import { describe, expect, it } from "vitest";
import { describeRunRetryState, formatRetryReason } from "./runRetryState";

describe("runRetryState", () => {
  it("formats internal retry reasons for operators", () => {
    expect(formatRetryReason("transient_failure")).toBe("Transient failure");
    expect(formatRetryReason("native_provider_overloaded")).toBe("Model at capacity");
    expect(formatRetryReason("issue_continuation_needed")).toBe("Continuation needed");
    expect(formatRetryReason("max_turns_continuation")).toBe("Max-turn continuation");
    expect(formatRetryReason("custom_reason")).toBe("custom reason");
    expect(formatRetryReason("provider_connection_wait")).toBe("Waiting for the AI provider connection");
  });

  it("describes scheduled retries", () => {
    expect(
      describeRunRetryState({
        status: "scheduled_retry",
        retryOfRunId: "run-1",
        scheduledRetryAttempt: 2,
        scheduledRetryReason: "transient_failure",
        scheduledRetryAt: "2026-04-18T20:15:00.000Z",
      }),
    ).toMatchObject({
      kind: "scheduled",
      badgeLabel: "Retry scheduled",
      detail: "Attempt 2 · Transient failure",
    });
  });

  it.each([
    ["ai_connection_pool_wait", { wakeReason: "provider_limit_retry" }, "Usage limit"],
    ["transient_failure", { errorFamily: "provider_quota" }, "Usage limit"],
    ["ai_connection_pool_wait", { wakeReason: "activity_hours_retry" }, "Activity hours"],
    ["ai_connection_pool_wait", { wakeReason: "issue_monitor_due", scheduledRetryHold: { retryOfRunId: "run-1", wakeReason: "provider_limit_retry" } }, "Usage limit"],
    ["ai_connection_pool_wait", { wakeReason: "issue_monitor_due", scheduledRetryHold: { retryOfRunId: "run-1", wakeReason: "activity_hours_retry" } }, "Activity hours"],
    ["ai_connection_pool_wait", { wakeReason: "issue_monitor_due", scheduledRetryHold: { retryOfRunId: "run-1", wakeReason: "ai_connection_pool_retry" } }, "Pool exhausted"],
    ["transient_failure", { wakeReason: "issue_monitor_due", scheduledRetryHold: { retryOfRunId: "run-1", wakeReason: "provider_limit_retry" } }, "Retry scheduled"],
    ["ai_connection_pool_wait", { wakeReason: "activity_hours_retry", scheduledRetryHold: { retryOfRunId: "run-0", wakeReason: "provider_limit_retry" } }, "Activity hours"],
    ["ai_connection_pool_wait", {}, "Pool exhausted"],
  ])("labels a %s wait from its cause %o", (scheduledRetryReason, contextSnapshot, badgeLabel) => {
    expect(describeRunRetryState({ status: "scheduled_retry", retryOfRunId: "run-1", scheduledRetryReason, contextSnapshot })?.badgeLabel).toBe(badgeLabel);
  });

  it.each(["provider_limit_retry", "issue_monitor_due"])("names no current wait for a started retry (%s)", wakeReason => {
    expect(describeRunRetryState({ status: "running", retryOfRunId: "run-1", scheduledRetryAttempt: 1,
      scheduledRetryReason: "ai_connection_pool_wait", contextSnapshot: { wakeReason } })?.detail).toBe("Attempt 1");
  });

  it("describes max-turn continuation retries distinctly", () => {
    expect(
      describeRunRetryState({
        status: "scheduled_retry",
        retryOfRunId: "run-max-turns",
        scheduledRetryAttempt: 1,
        scheduledRetryReason: "max_turns_continuation",
        scheduledRetryAt: "2026-04-18T20:15:00.000Z",
      }),
    ).toMatchObject({
      kind: "scheduled",
      badgeLabel: "Continuation scheduled",
      detail: "Attempt 1 · Max-turn continuation",
    });
  });

  it("describes exhausted retries", () => {
    expect(
      describeRunRetryState({
        status: "failed",
        retryOfRunId: "run-1",
        scheduledRetryAttempt: 4,
        scheduledRetryReason: "transient_failure",
        retryExhaustedReason: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
      }),
    ).toMatchObject({
      kind: "exhausted",
      badgeLabel: "Retry exhausted",
      detail: "Attempt 4 · Transient failure · Automatic retries exhausted",
      secondary: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued Manual intervention required.",
    });
  });
});
