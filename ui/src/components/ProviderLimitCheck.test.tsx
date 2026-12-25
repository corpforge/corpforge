// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME, type Issue } from "@corpforge/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/api-error";
import { IssueMonitorBanner, IssueMonitorComposerStrip } from "./IssueMonitorBanner";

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
    activeRecoveryAction: { cause: "native_provider_usage_limit", status: "active", evidence: { providerLimitResetAt: RESET_AT } },
  } as unknown as Issue,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

  it("keeps monitor cancellation for a quota monitor only", async () => {
    const onCancel = vi.fn();
    await render(<IssueMonitorBanner issue={limitWaits["quota monitor"]} onCancelMonitor={onCancel} />);
    expect(container.querySelector('[aria-label="Cancel monitor"]')).not.toBeNull();
    await render(<IssueMonitorBanner issue={limitWaits["scheduled retry"]} onCancelMonitor={onCancel} />);
    expect(container.querySelector('[aria-label="Cancel monitor"]')).toBeNull();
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
