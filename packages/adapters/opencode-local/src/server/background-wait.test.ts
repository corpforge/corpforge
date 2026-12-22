import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOpenCodeBackgroundWaitGuard, resolveOpenCodeBackgroundWaitTimeoutSec } from "./background-wait.js";
import type { LocalProcessIdentity, StopProcessOutcome } from "./process-tree.js";

function shellStarted(id: string, pid: number, input: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "tool_use",
    sessionID: "ses_fixture",
    part: {
      tool: "shell",
      state: {
        status: "completed",
        input: { background: true, command: "pnpm dev", ...input },
        output: `Command moved to the background (shell ID: ${id}).\nPID: ${pid}\nOutput is streaming to: /tmp/shell/${id}.out`,
        metadata: { metadata: { status: "running", shellID: id, pid }, content: [] },
      },
    },
  });
}

function backgroundWait(...ids: string[]) {
  return JSON.stringify({
    type: "background_wait",
    sessionID: "ses_fixture",
    jobs: ids.map((id) => ({ id, kind: "shell", title: "pnpm dev" })),
  });
}

const stepStart = JSON.stringify({ type: "step_start", sessionID: "ses_fixture", part: {} });

describe("OpenCode background wait guard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const createGuard = (waitTimeoutSec = 60) => {
    const readProcessStartedAt = vi.fn(async (pid: number): Promise<string | null> => `start-${pid}`);
    const stopProcess = vi.fn(async (_target: LocalProcessIdentity): Promise<StopProcessOutcome> => "stopped");
    const onLog = vi.fn(async () => {});
    const guard = createOpenCodeBackgroundWaitGuard({ waitTimeoutSec, readProcessStartedAt, stopProcess, onLog });
    return { guard, readProcessStartedAt, stopProcess, onLog };
  };

  it("stops a background command OpenCode keeps waiting for and records it", async () => {
    const { guard, stopProcess, onLog } = createGuard(60);
    guard.observe(`${shellStarted("sh_server", 4242)}\r\n`);
    guard.observe(`${backgroundWait("sh_server")}\r\n`);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(stopProcess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await guard.dispose();

    expect(stopProcess).toHaveBeenCalledWith({ pid: 4242, startedAt: "start-4242" });
    expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining("stopping process 4242"));
    expect(guard.evidence()).toEqual({
      kind: "opencode_background_wait_timeout",
      stopped: true,
      stopReason: "unmanaged_background_task_stopped",
      reason: "unmanaged background task stopped; no durable live path",
      waitTimeoutSec: 60,
      jobs: [{ id: "sh_server", command: "pnpm dev", pid: 4242, outputFile: "/tmp/shell/sh_server.out", waitedSec: 60 }],
    });
  });

  it("keeps waiting while OpenCode resumes the agent after the command finishes", async () => {
    const { guard, stopProcess } = createGuard(60);
    guard.observe(`${shellStarted("sh_tests", 7)}\n${backgroundWait("sh_tests")}\n`);
    await vi.advanceTimersByTimeAsync(30_000);
    guard.observe(`${stepStart}\n`);
    await vi.advanceTimersByTimeAsync(120_000);
    await guard.dispose();

    expect(stopProcess).not.toHaveBeenCalled();
    expect(guard.evidence()).toBeNull();
  });

  it("gives a command that declared a long timeout that timeout instead of the default", async () => {
    const { guard, stopProcess } = createGuard(60);
    guard.observe(`${shellStarted("sh_suite", 9, { command: "pnpm test:run", timeout: 3 * 60 * 60 * 1000 })}\n`);
    guard.observe(`${backgroundWait("sh_suite")}\n`);

    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(stopProcess).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 60_000);
    await guard.dispose();
    expect(stopProcess).toHaveBeenCalledWith({ pid: 9, startedAt: "start-9" });
  });

  it("stops each job at its own deadline when one wait mixes declared and undeclared timeouts", async () => {
    const { guard, stopProcess } = createGuard(60);
    guard.observe(`${shellStarted("sh_server", 4242)}\n`);
    guard.observe(`${shellStarted("sh_suite", 9, { command: "pnpm test:run", timeout: 3 * 60 * 60 * 1000 })}\n`);
    guard.observe(`${backgroundWait("sh_server", "sh_suite")}\n`);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopProcess.mock.calls).toEqual([[{ pid: 4242, startedAt: "start-4242" }]]);
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000 - 1_000);
    expect(stopProcess.mock.calls).toEqual([[{ pid: 4242, startedAt: "start-4242" }]]);
    await vi.advanceTimersByTimeAsync(1_000);
    await guard.dispose();

    expect(stopProcess.mock.calls).toEqual([[{ pid: 4242, startedAt: "start-4242" }], [{ pid: 9, startedAt: "start-9" }]]);
    expect(guard.evidence()?.jobs.map((job) => job.id)).toEqual(["sh_server", "sh_suite"]);
  });

  it("does not stop a job early when its declared timeout exceeds the longest timer", async () => {
    const { guard, stopProcess } = createGuard(60);
    guard.observe(`${shellStarted("sh_long", 9, { timeout: 40 * 24 * 60 * 60 * 1000 })}\n${backgroundWait("sh_long")}\n`);
    await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60 * 1000);
    await guard.dispose();
    expect(stopProcess).not.toHaveBeenCalled();
  });

  it("does not record a job as stopped when the stop is not confirmed", async () => {
    const { guard, stopProcess, onLog } = createGuard(1);
    stopProcess.mockResolvedValue("unconfirmed");
    guard.observe(`${shellStarted("sh_server", 4242)}\n${backgroundWait("sh_server")}\n`);
    await vi.advanceTimersByTimeAsync(1_000);
    await guard.dispose();
    expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining("could not confirm"));
    expect(guard.evidence()).toBeNull();
  });

  it("identifies the process when OpenCode reports it, not when the wait runs out", async () => {
    const { guard, readProcessStartedAt, stopProcess, onLog } = createGuard(60);
    guard.observe(`${shellStarted("sh_server", 4242)}\n`);
    await vi.advanceTimersByTimeAsync(0);
    readProcessStartedAt.mockResolvedValue("reused");
    stopProcess.mockResolvedValue("identity_changed");
    guard.observe(`${backgroundWait("sh_server")}\n`);
    await vi.advanceTimersByTimeAsync(60_000);
    await guard.dispose();

    expect(stopProcess.mock.calls).toEqual([[{ pid: 4242, startedAt: "start-4242" }]]);
    expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining("no longer the one"));
    expect(guard.evidence()).toBeNull();
  });

  it("tries to identify the process again while OpenCode still reports the job as running", async () => {
    const { guard, readProcessStartedAt, stopProcess } = createGuard(1);
    readProcessStartedAt.mockResolvedValueOnce(null);
    guard.observe(`${shellStarted("sh_server", 4242)}\n${backgroundWait("sh_server")}\n`);
    await vi.advanceTimersByTimeAsync(1_000);
    await guard.dispose();
    expect(stopProcess).toHaveBeenCalledWith({ pid: 4242, startedAt: "start-4242" });
  });

  it("does not stop a process it could not identify", async () => {
    const { guard, readProcessStartedAt, stopProcess, onLog } = createGuard(1);
    readProcessStartedAt.mockResolvedValue(null);
    guard.observe(`${shellStarted("sh_server", 4242)}\n${backgroundWait("sh_server")}\n`);
    await vi.advanceTimersByTimeAsync(1_000);
    await guard.dispose();
    expect(stopProcess).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining("could not identify"));
    expect(guard.evidence()).toBeNull();
  });

  it("reads records split across output chunks", async () => {
    const { guard, stopProcess } = createGuard(1);
    const record = `${shellStarted("sh_split", 11)}\n${backgroundWait("sh_split")}\n`;
    guard.observe(record.slice(0, 40));
    guard.observe(record.slice(40, 200));
    guard.observe(record.slice(200));
    await vi.advanceTimersByTimeAsync(1_000);
    await guard.dispose();
    expect(stopProcess).toHaveBeenCalledWith({ pid: 11, startedAt: "start-11" });
  });

  it("waits without limit when the wait timeout is disabled", async () => {
    const { guard, stopProcess } = createGuard(0);
    guard.observe(`${shellStarted("sh_server", 4242)}\n${backgroundWait("sh_server")}\n`);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    await guard.dispose();
    expect(stopProcess).not.toHaveBeenCalled();
  });

  it("reports a waiting job whose process it does not know without stopping anything", async () => {
    const { guard, stopProcess, onLog } = createGuard(1);
    guard.observe(`${backgroundWait("sh_unknown")}\n`);
    await vi.advanceTimersByTimeAsync(1_000);
    await guard.dispose();
    expect(stopProcess).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenCalledWith("stdout", expect.stringContaining("cannot stop it"));
    expect(guard.evidence()).toBeNull();
  });

  it.each([
    [{}, 1800],
    [{ backgroundWaitTimeoutSec: 90 }, 90],
    [{ backgroundWaitTimeoutSec: 0 }, 0],
    [{ backgroundWaitTimeoutSec: -5 }, 0],
    [{ backgroundWaitTimeoutSec: "90" }, 1800],
  ])("resolves the configured wait timeout %j to %s", (config, expected) => {
    expect(resolveOpenCodeBackgroundWaitTimeoutSec(config)).toBe(expected);
  });
});
