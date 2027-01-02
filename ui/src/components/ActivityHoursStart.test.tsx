// @vitest-environment jsdom

import { act } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import type { Issue } from "@corpforge/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/api-error";
import { useActivityHoursStart } from "../hooks/useActivityHoursStart";
import { queryKeys } from "../lib/queryKeys";
import { IssueMonitorBanner, IssueMonitorComposerStrip } from "./IssueMonitorBanner";

const issuesApi = vi.hoisted(() => ({ startActivityHoursWait: vi.fn() }));
vi.mock("../api/issues", () => ({ issuesApi }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const waitingIssue = (overrides: Record<string, unknown> = {}) => ({
  id: "issue-1", identifier: "CF-1", status: "todo",
  scheduledRetry: {
    runId: "run-1", status: "scheduled_retry", scheduledRetryAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    scheduledRetryAttempt: 1, scheduledRetryReason: "ai_connection_pool_wait", waitKind: "activity_hours", canStartNow: true, ...overrides,
  },
}) as unknown as Issue;

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let current: Issue;
const readIssue = vi.fn(async () => current);

function Surfaces() {
  const { data: issue } = useQuery({ queryKey: queryKeys.issues.detail("CF-1"), queryFn: readIssue, initialData: current });
  const start = useActivityHoursStart(issue);
  return <>
    <section><IssueMonitorBanner issue={issue} activityHoursStart={start} onCheckNow={vi.fn()} onRetryNow={vi.fn()} /></section>
    <IssueMonitorComposerStrip issue={issue} activityHoursStart={start} onCheckNow={vi.fn()} onRetryNow={vi.fn()} />
  </>;
}

async function render(issue: Issue) {
  current = issue;
  await act(async () => root.render(<QueryClientProvider client={client}><Surfaces /></QueryClientProvider>));
}
const labels = () => Array.from(container.querySelectorAll("button")).map(item => item.textContent);
async function press() {
  await act(async () => {
    container.querySelector("button")!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}
async function settled(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    check();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  readIssue.mockImplementation(async () => current);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("task waiting for the activity hours", () => {
  it("starts the waiting run from the banner and the composer strip", async () => {
    let finish!: (value: unknown) => void;
    issuesApi.startActivityHoursWait.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await render(waitingIssue());
    expect(labels()).toEqual(["Start now", "Start now"]);
    await press();
    expect(issuesApi.startActivityHoursWait).toHaveBeenCalledExactlyOnceWith("issue-1", "run-1");
    expect(labels()).toEqual(["Starting…", "Starting…"]);
    expect(Array.from(container.querySelectorAll("button")).every(item => item.disabled)).toBe(true);
    current = { ...current, scheduledRetry: null };
    finish({ outcome: "started", message: "The work starts now.", runId: "run-1", scheduledRetryAt: null });
    await settled(() => expect(container.textContent).toBe(""));
  });

  it("shows on both surfaces why the work did not start", async () => {
    const message = "The work did not start because the agent is paused. It keeps waiting for the activity hours.";
    issuesApi.startActivityHoursWait.mockImplementation(async () => {
      current = waitingIssue({ startBlockedMessage: message });
      return { outcome: "blocked", message, runId: "run-1", scheduledRetryAt: null };
    });
    await render(waitingIssue());
    await press();
    await settled(() => expect(Array.from(container.querySelectorAll('[role="status"]')).map(item => item.textContent)).toEqual([message, message]));
    expect(labels()).toEqual(["Start now", "Start now"]);
  });

  it("shows a reason saved by the server after the press", async () => {
    await render(waitingIssue({ startBlockedMessage: "The work did not start because a budget limit stops this work." }));
    expect(container.querySelector("section")!.textContent).toContain("a budget limit stops this work");
  });

  it("shows the new reason when the task cannot be read again, and the saved one after it is", async () => {
    const message = "The work did not start because the task is paused. It keeps waiting for the activity hours.";
    issuesApi.startActivityHoursWait.mockResolvedValue({ outcome: "blocked", message, runId: "run-1", scheduledRetryAt: null });
    await render(waitingIssue({ startBlockedMessage: "An older reason" }));
    readIssue.mockRejectedValue(new Error("Offline"));
    const reasons = () => Array.from(container.querySelectorAll('[role="status"]')).map(item => item.textContent);
    await press();
    await settled(() => expect(reasons()).toEqual([message, message]));
    current = waitingIssue({ startBlockedMessage: "A later reason" });
    readIssue.mockImplementation(async () => current);
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.issues.detail("CF-1") }); });
    await settled(() => expect(reasons()).toEqual(["A later reason", "A later reason"]));
  });

  it("reads the task again after a failed request", async () => {
    issuesApi.startActivityHoursWait.mockRejectedValue(new ApiError("Gateway timeout", 504, null));
    await render(waitingIssue());
    current = { ...current, scheduledRetry: null };
    await press();
    await settled(() => expect(container.textContent).toBe(""));
  });

  it("reports a failed request", async () => {
    issuesApi.startActivityHoursWait.mockRejectedValue(new ApiError("Missing permission", 403, null));
    await render(waitingIssue());
    await press();
    await settled(() => expect(container.querySelectorAll('[role="alert"]')).toHaveLength(2));
  });

  it("offers no button to a person who cannot start the work", async () => {
    await render(waitingIssue({ canStartNow: false }));
    expect(container.textContent).toContain("Waiting for activity hours");
    expect(labels()).toEqual([]);
  });

  it.each([null, "provider_limit"])("offers no Start now in a %s wait", async waitKind => {
    await render(waitingIssue({ waitKind, startBlockedMessage: "Hidden reason" }));
    expect(container.textContent).not.toContain("Start now");
    expect(container.textContent).not.toContain("Hidden reason");
  });

  it("says it waits for the previous run to close, without a start time", async () => {
    await render(waitingIssue({ canStartNow: false, startsAfterCleanup: true, scheduledRetryAt: new Date(Date.now() + 30_000).toISOString() }));
    expect(container.querySelector("section")!.textContent).toContain("Waiting for the previous run to close");
    expect(container.textContent).toContain("Work starts when it finishes.");
    expect(container.textContent).not.toMatch(/Work starts (in|due|overdue)|activity hours/);
    expect(labels()).toEqual([]);
  });

  it("does not say that a reply wakes the agent now", async () => {
    await render(waitingIssue());
    expect(container.textContent).not.toContain("wakes the agent now");
    expect(container.textContent).toContain("The agent reads them when the work starts.");
  });
});
