// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME, type Issue, type TaskInterruptionPresentation } from "@corpforge/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/api-error";
import * as monitorSurfaces from "./IssueMonitorBanner";
import { IssueMonitorBanner, IssueMonitorComposerStrip, hasVisibleMonitorSurface } from "./IssueMonitorBanner";

const issuesApi = vi.hoisted(() => ({ checkProviderLimitNow: vi.fn() }));
const agentsApi = vi.hoisted(() => ({ providerLimit: vi.fn(), checkProviderLimitNow: vi.fn() }));
vi.mock("../api/issues", () => ({ issuesApi }));
vi.mock("../api/agents", () => ({ agentsApi }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RESET_AT = new Date(Date.now() + 3 * 60 * 60_000).toISOString();

const scheduledRetry = (overrides: Record<string, unknown>) => ({
  id: "issue-1",
  status: "in_progress",
  scheduledRetry: {
    status: "scheduled_retry", scheduledRetryAt: RESET_AT, scheduledRetryAttempt: 1,
    scheduledRetryReason: "ai_connection_pool_wait", ...overrides,
  },
}) as unknown as Issue;

const limitWaits = {
  "scheduled retry": scheduledRetry({ waitKind: "provider_limit" }),
  "quota monitor": {
    id: "issue-1", status: "in_progress", scheduledRetry: null,
    executionPolicy: { monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, nextCheckAt: RESET_AT } },
    executionState: { monitor: { status: "scheduled", nextCheckAt: RESET_AT, attemptCount: 0, serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME } },
  } as unknown as Issue,
  "blocked native task": {
    id: "issue-1", status: "blocked", scheduledRetry: null, executionState: null,
    activeRecoveryAction: { cause: "native_provider_usage_limit", status: "active", evidence: { providerLimitResetAt: RESET_AT, providerLimitAutomatic: true } },
  } as unknown as Issue,
};

const resumedIssue = { id: "issue-1", status: "in_progress", scheduledRetry: null, executionState: null } as unknown as Issue;
const interruption: TaskInterruptionPresentation = { intentId: null, responsibility: "system", state: "retry_scheduled", nextRetryAt: RESET_AT,
  canRetry: true, userAction: null, sourceRunIds: ["run-1"], observedRunId: "run-1" };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  client.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

async function render(node: ReactNode) {
  await act(async () => {
    root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  });
}

function button(label: string) {
  return Array.from(container.querySelectorAll("button")).find((item) => item.textContent === label);
}

async function click(label: string) {
  await act(async () => {
    button(label)!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function settled(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    check();
  });
}

describe("task waiting for the provider usage limit", () => {
  it.each(Object.entries(limitWaits))("checks the limit instead of the monitor for a %s", async (_name, issue) => {
    const onCheckNow = vi.fn();
    const onRetryNow = vi.fn();
    issuesApi.checkProviderLimitNow.mockResolvedValue({ outcome: "still_limited", message: "Still limited.", resumed: 0, keptWaiting: 1 });
    await render(<>
      <IssueMonitorBanner issue={issue} onCheckNow={onCheckNow} onRetryNow={onRetryNow} />
      <IssueMonitorComposerStrip issue={issue} onCheckNow={onCheckNow} onRetryNow={onRetryNow} />
    </>);
    expect(container.textContent).toContain("Waiting for the provider usage limit");
    expect(container.textContent).not.toContain("Pool exhausted");
    expect(Array.from(container.querySelectorAll("button")).map((item) => item.textContent)).toEqual(["Check usage limit"]);
    await click("Check usage limit");
    expect(issuesApi.checkProviderLimitNow).toHaveBeenCalledExactlyOnceWith("issue-1");
    expect(onCheckNow).not.toHaveBeenCalled();
    expect(onRetryNow).not.toHaveBeenCalled();
  });

  it.each([
    ["usage_available", "Usage is available. 2 tasks resumed."],
    ["still_limited", "The account is still at its usage limit."],
    ["check_failed", "CorpForge couldn't check the limit: the command was not found."],
  ])("shows the %s result", async (outcome, message) => {
    issuesApi.checkProviderLimitNow.mockResolvedValue({ outcome, message, resumed: 0, keptWaiting: 0 });
    await render(<IssueMonitorBanner issue={limitWaits["scheduled retry"]} />);
    await click("Check usage limit");
    await settled(() => expect(container.querySelector('[role="status"]')?.textContent).toBe(message));
  });

  it("disables the button during the check and reports a failed request", async () => {
    let fail!: (error: Error) => void;
    issuesApi.checkProviderLimitNow.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
    await render(<IssueMonitorBanner issue={limitWaits["scheduled retry"]} />);
    await click("Check usage limit");
    expect(button("Checking…")?.disabled).toBe(true);
    await act(async () => { fail(new Error("offline")); });
    await settled(() => expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy());
    expect(button("Check usage limit")?.disabled).toBe(false);
  });

  it.each(Object.entries(limitWaits))("keeps the result visible after a %s ends", async (_name, issue) => {
    const message = "Usage is available. CorpForge resumed 1 task that waited for this account.";
    issuesApi.checkProviderLimitNow.mockResolvedValue({ outcome: "usage_available", message, resumed: 1, keptWaiting: 0 });
    await render(<IssueMonitorBanner issue={issue} />);
    await click("Check usage limit");
    await settled(() => expect(container.querySelector('[role="status"]')?.textContent).toBe(message));
    await render(<IssueMonitorBanner issue={resumedIssue} hasActiveRun />);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
    expect(container.textContent).not.toContain("Waiting for the provider usage limit");
    expect(container.querySelector("button")).toBeNull();
  });

  it("shows a result that arrives after the wait ended", async () => {
    let finish!: (result: unknown) => void;
    issuesApi.checkProviderLimitNow.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await render(<IssueMonitorBanner issue={limitWaits["scheduled retry"]} />);
    await click("Check usage limit");
    await render(<IssueMonitorBanner issue={resumedIssue} hasActiveRun />);
    expect(container.textContent).toBe("");
    await act(async () => { finish({ outcome: "usage_available", message: "Usage is available.", resumed: 1, keptWaiting: 0 }); });
    await settled(() => expect(container.querySelector('[role="status"]')?.textContent).toBe("Usage is available."));
  });

  it.each(Object.entries(limitWaits))("shows one notice for a %s", async (_name, issue) => {
    await render(<><IssueMonitorBanner issue={issue} /><IssueMonitorComposerStrip issue={issue} /></>);
    expect(container.textContent!.split("Waiting for the provider usage limit")).toHaveLength(2);
    expect(hasVisibleMonitorSurface(issue)).toBe(false);
  });

  it.each(Object.entries(limitWaits))("replaces the task's own retry notice for a %s", (_name, issue) => {
    expect(monitorSurfaces.waitBannerReplacesInterruption({ ...issue, interruption }, false)).toBe(true);
  });

  it("keeps the task's own notice for other waits and other controls", () => {
    const replaces = (issue: Issue, overrides: Partial<TaskInterruptionPresentation> = {}, hasActiveRun = false) =>
      monitorSurfaces.waitBannerReplacesInterruption({ ...issue, interruption: { ...interruption, ...overrides } }, hasActiveRun);
    const limit = limitWaits["scheduled retry"];
    expect(replaces(scheduledRetry({ scheduledRetryReason: "transient_failure", waitKind: null }))).toBe(false);
    expect(replaces(scheduledRetry({ waitKind: "activity_hours" }))).toBe(false);
    expect(replaces(resumedIssue)).toBe(false);
    expect(replaces(limit, { responsibility: "user", state: "waiting_for_user", userAction: "budget" })).toBe(false);
    expect(replaces(limit, { recoveryStep: "saving_previous_files" })).toBe(false);
    expect(replaces(limit, { state: "failed", retryPreparationFailed: true })).toBe(false);
    expect(replaces(limitWaits["blocked native task"], { state: "failed" })).toBe(true);
    expect(replaces(limitWaits["quota monitor"], {}, true)).toBe(false);
  });

  it("keeps Retry for a blocked native task that CorpForge does not resume at the reset", () => {
    const hold = limitWaits["blocked native task"];
    for (const evidence of [{}, { providerLimitResetAt: RESET_AT }, { providerLimitResetAt: RESET_AT, providerLimitAutomatic: false },
      { providerLimitResetAt: RESET_AT, providerLimitAutomatic: true, providerLimitResume: { state: "not_requested" } }]) {
      const issue = { ...hold, interruption, activeRecoveryAction: { ...hold.activeRecoveryAction!, evidence } } as Issue;
      expect(monitorSurfaces.waitBannerReplacesInterruption(issue, false)).toBe(false);
    }
  });

  const hold = (evidence: Record<string, unknown>) => ({ ...limitWaits["blocked native task"],
    activeRecoveryAction: { ...limitWaits["blocked native task"].activeRecoveryAction!, evidence } }) as Issue;

  it.each(Object.entries(limitWaits))("says when work starts for a %s that resumes by itself", async (_name, issue) => {
    await render(<IssueMonitorBanner issue={issue} />);
    expect(container.textContent).toMatch(/Work starts in (3h|2h 59m)/);
  });

  it.each([
    ["a reset that is too far away", { providerLimitResetAt: new Date(Date.now() + 21 * 24 * 60 * 60_000 + 60_000).toISOString(), providerLimitAutomatic: false }, /The limit resets in 21d/],
    ["an automatic Retry that CorpForge gave up", { providerLimitResetAt: RESET_AT, providerLimitAutomatic: true, providerLimitResume: { state: "not_requested" } }, /The limit resets in (3h|2h 59m)/],
    ["a wait of an earlier version", { providerLimitResetAt: RESET_AT }, /The limit resets in (3h|2h 59m)/],
    ["a reset that passed", { providerLimitResetAt: new Date(Date.now() - 60 * 60_000).toISOString(), providerLimitAutomatic: false }, /The limit was due to reset/],
    ["a reset that the provider did not report", {}, /did not report when the limit resets/],
  ])("asks the person to retry after %s", async (_name, evidence, reset) => {
    await render(<IssueMonitorBanner issue={hold(evidence)} />);
    expect(container.textContent).not.toContain("Work starts");
    expect(container.textContent).toMatch(reset);
    expect(container.textContent).toContain("Retry the task");
  });

  it("counts down while a blocked native task waits", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-27T10:00:00.000Z") });
    try {
      await act(async () => root.render(<QueryClientProvider client={client}>
        <IssueMonitorBanner issue={hold({ providerLimitResetAt: "2026-12-27T13:00:00.000Z", providerLimitAutomatic: true })} /></QueryClientProvider>));
      expect(container.textContent).toContain("Work starts in 3h");
      await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60 * 60_000); });
      expect(container.textContent).toContain("Work starts in 1h");
    } finally { vi.useRealTimers(); }
  });

  it("shows the limit and its time while an ordinary monitor also waits", async () => {
    const monitorAt = new Date(Date.now() + 9 * 60 * 60_000).toISOString();
    const issue = { ...limitWaits["scheduled retry"], monitorNextCheckAt: monitorAt,
      executionPolicy: { monitor: { serviceName: "github", nextCheckAt: monitorAt } },
      executionState: { monitor: { status: "scheduled", nextCheckAt: monitorAt, attemptCount: 0, serviceName: "github" } } } as unknown as Issue;
    await render(<IssueMonitorBanner issue={issue} onCheckNow={vi.fn()} onCancelMonitor={vi.fn()} />);
    expect(container.textContent).toContain("Waiting for the provider usage limit");
    expect(container.textContent).toMatch(/Work starts in (3h|2h 59m)/);
    expect(Array.from(container.querySelectorAll("button")).map((item) => item.textContent)).toEqual(["Check usage limit"]);
  });

  it("offers no check to a person who cannot change the task", async () => {
    await render(<IssueMonitorBanner issue={limitWaits["scheduled retry"]} canCheckProviderLimit={false} />);
    expect(container.textContent).toContain("Work starts in");
    expect(container.textContent).not.toContain("check it now");
    expect(container.querySelector("button")).toBeNull();
  });

  it("keeps monitor cancellation for a quota monitor only", async () => {
    const onCancel = vi.fn();
    await render(<IssueMonitorBanner issue={limitWaits["quota monitor"]} onCancelMonitor={onCancel} />);
    expect(container.querySelector('[aria-label="Cancel monitor"]')).not.toBeNull();
    await render(<IssueMonitorBanner issue={limitWaits["scheduled retry"]} onCancelMonitor={onCancel} />);
    expect(container.querySelector('[aria-label="Cancel monitor"]')).toBeNull();
  });
});

describe("activity hours wait", () => {
  const waiting = scheduledRetry({ waitKind: "activity_hours" });
  const presentation: TaskInterruptionPresentation = { ...interruption, canRetry: false,
    retryWait: { reason: "activity_hours", message: "Waiting for activity hours." } };
  const replaces = (issue: Issue) => monitorSurfaces.waitBannerReplacesInterruption({ ...issue, interruption: presentation }, false);

  it("leaves the banner as the only notice of a task", () => {
    expect(replaces(waiting)).toBe(true);
    expect(hasVisibleMonitorSurface(waiting)).toBe(false);
  });

  it("keeps the composer strip in a conversation, which has no banner", () => {
    const conversation = { ...waiting, conversationAgentId: "agent-1" } as Issue;
    expect(replaces(conversation)).toBe(true);
    expect(hasVisibleMonitorSurface(conversation)).toBe(true);
  });

  it("keeps the task's own notice when the banner shows another monitor", () => {
    const monitored = { ...waiting, executionPolicy: { monitor: { serviceName: "github", nextCheckAt: RESET_AT } },
      executionState: { monitor: { status: "scheduled", nextCheckAt: RESET_AT, attemptCount: 0, serviceName: "github" } } } as unknown as Issue;
    expect(replaces(monitored)).toBe(false);
  });
});

describe("other scheduled retries", () => {
  it("offers no action while waiting for activity hours", async () => {
    await render(<IssueMonitorBanner issue={scheduledRetry({ waitKind: "activity_hours" })} onCheckNow={vi.fn()} onRetryNow={vi.fn()} />);
    expect(container.textContent).toContain("Waiting for activity hours");
    expect(container.textContent).not.toContain("Pool exhausted");
    expect(container.querySelector("button")).toBeNull();
  });

  it.each(["ai_connection_pool_wait", "transient_failure"])("retries %s for real instead of calling the monitor", async (scheduledRetryReason) => {
    const onCheckNow = vi.fn();
    const onRetryNow = vi.fn();
    await render(<IssueMonitorBanner issue={scheduledRetry({ scheduledRetryReason, waitKind: null })} onCheckNow={onCheckNow} onRetryNow={onRetryNow} />);
    await click("Retry now");
    expect(onRetryNow).toHaveBeenCalledOnce();
    expect(onCheckNow).not.toHaveBeenCalled();
  });
});

describe("scheduled retry after the monitor already fired", () => {
  const afterMonitor = (overrides: Record<string, unknown>) => ({
    ...scheduledRetry(overrides),
    monitorAttemptCount: 3,
    executionState: { monitor: { status: "triggered", nextCheckAt: null, attemptCount: 3, serviceName: "github" } },
  }) as unknown as Issue;
  const surfaces = [["banner", IssueMonitorBanner], ["composer strip", IssueMonitorComposerStrip]] as const;

  it.each(surfaces)("offers no action in the %s while waiting for activity hours", async (_name, Surface) => {
    await render(<Surface issue={afterMonitor({ waitKind: "activity_hours" })} onCheckNow={vi.fn()} onRetryNow={vi.fn()} />);
    expect(container.textContent).toContain("Waiting for activity hours");
    expect(container.textContent).not.toContain("github");
    expect(container.querySelector("button")).toBeNull();
  });

  it.each(surfaces)("retries for real from the %s", async (_name, Surface) => {
    const onCheckNow = vi.fn();
    const onRetryNow = vi.fn();
    await render(<Surface issue={afterMonitor({ scheduledRetryReason: "transient_failure", waitKind: null })} onCheckNow={onCheckNow} onRetryNow={onRetryNow} />);
    expect(container.textContent).not.toContain("github");
    await click("Retry now");
    expect(onRetryNow).toHaveBeenCalledOnce();
    expect(onCheckNow).not.toHaveBeenCalled();
  });

  it("checks the usage limit from the banner only", async () => {
    const issue = afterMonitor({ waitKind: "provider_limit" });
    expect(hasVisibleMonitorSurface(issue)).toBe(false);
    await render(<><IssueMonitorBanner issue={issue} onCheckNow={vi.fn()} /><IssueMonitorComposerStrip issue={issue} onCheckNow={vi.fn()} /></>);
    expect(container.textContent).toContain("Waiting for the provider usage limit");
    expect(Array.from(container.querySelectorAll("button")).map((item) => item.textContent)).toEqual(["Check usage limit"]);
  });
});

describe("agent page", () => {
  async function renderAgent() {
    const { AgentProviderLimitBanner } = await import("./ProviderLimitCheck");
    await render(<AgentProviderLimitBanner agentId="agent-1" companyId="company-1" />);
  }

  it("shows nothing when no task waits for the limit", async () => {
    agentsApi.providerLimit.mockResolvedValue({ waiting: 0, resetAt: null });
    await renderAgent();
    expect(container.textContent).toBe("");
  });

  it("keeps the waiting notice when the account is still limited", async () => {
    agentsApi.providerLimit.mockResolvedValue({ waiting: 2, resetAt: RESET_AT });
    agentsApi.checkProviderLimitNow.mockResolvedValue({ outcome: "still_limited", message: "Still limited.", resumed: 0, keptWaiting: 2 });
    await renderAgent();
    await vi.waitFor(() => expect(container.textContent).toContain("2 tasks wait"));
    expect(container.textContent).toContain("The next reset is expected in");
    expect(container.textContent).not.toContain("Work starts");
    await click("Check usage limit");
    expect(agentsApi.checkProviderLimitNow).toHaveBeenCalledExactlyOnceWith("agent-1", "company-1");
    await settled(() => expect(container.querySelector('[role="status"]')?.textContent).toBe("Still limited."));
    expect(button("Check usage limit")).toBeDefined();
  });

  it("keeps the result visible after the waiting tasks resume", async () => {
    agentsApi.providerLimit.mockResolvedValueOnce({ waiting: 1, resetAt: null }).mockResolvedValue({ waiting: 0, resetAt: null });
    agentsApi.checkProviderLimitNow.mockResolvedValue({ outcome: "usage_available", message: "Usage is available.", resumed: 1, keptWaiting: 0 });
    await renderAgent();
    await vi.waitFor(() => expect(button("Check usage limit")).toBeDefined());
    await click("Check usage limit");
    await vi.waitFor(() => expect(button("Check usage limit")).toBeUndefined());
    await settled(() => expect(container.querySelector('[role="status"]')?.textContent).toBe("Usage is available."));
  });

  it("shows a failed status read and reads it again on request", async () => {
    agentsApi.providerLimit.mockRejectedValueOnce(new ApiError("Database unavailable", 500, { error: "Database unavailable" }))
      .mockResolvedValue({ waiting: 1, resetAt: RESET_AT });
    await renderAgent();
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy());
    expect(container.textContent).toContain("Couldn't read the usage limit status");
    await click("Retry");
    await vi.waitFor(() => expect(container.textContent).toContain("1 task waits"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(agentsApi.providerLimit).toHaveBeenCalledTimes(2);
  });

  it("shows nothing to a person who cannot wake the agent", async () => {
    agentsApi.providerLimit.mockRejectedValue(new ApiError("Forbidden", 403, { error: "Forbidden" }));
    await renderAgent();
    await vi.waitFor(() => expect(agentsApi.providerLimit).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(container.textContent).toBe("");
  });

  it("shows a mixed result while other work keeps waiting", async () => {
    const message = "Usage is available. CorpForge resumed 1 task that waited for this account. 1 task keeps waiting because the provider still reports a usage limit for model-two.";
    agentsApi.providerLimit.mockResolvedValueOnce({ waiting: 2, resetAt: RESET_AT }).mockResolvedValue({ waiting: 1, resetAt: RESET_AT });
    agentsApi.checkProviderLimitNow.mockResolvedValue({ outcome: "usage_available", message, resumed: 1, keptWaiting: 1 });
    await renderAgent();
    await vi.waitFor(() => expect(container.textContent).toContain("2 tasks wait"));
    await click("Check usage limit");
    await vi.waitFor(() => expect(container.textContent).toContain("1 task waits"));
    await settled(() => expect(container.querySelector('[role="status"]')?.textContent).toBe(message));
    expect(button("Check usage limit")).toBeDefined();
  });
});
