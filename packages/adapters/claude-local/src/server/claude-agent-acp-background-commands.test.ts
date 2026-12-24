import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { CorpforgeBackgroundCommands } = await import(
  new URL("../../node_modules/@agentclientprotocol/claude-agent-acp/dist/corpforge-background-commands.js", import.meta.url).href
);

const HOUR_MS = 60 * 60_000;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function setup(tools: Record<string, { name: string; input: Record<string, unknown> }>, enabled = true) {
  const turn = { settled: false };
  const session = {
    activeTurn: turn,
    lastSessionState: "idle",
    toolUseCache: tools,
    query: { stopTask: vi.fn(async () => {}) },
  };
  const published: Array<Record<string, unknown>> = [];
  const commands = new CorpforgeBackgroundCommands({
    session,
    enabled,
    logger: { error: vi.fn() },
    publish: async (update: Record<string, unknown>) => { published.push(update); },
  });
  const settle = vi.fn(() => { turn.settled = true; });
  const start = (id: string, toolUseId: string, extra: Record<string, unknown> = {}) => commands.taskStarted({
    task_id: id, tool_use_id: toolUseId, task_type: "local_bash", is_backgrounded: true, description: "Checks", ...extra,
  });
  return { commands, session, turn, published, settle, start };
}

const bash = (input: Record<string, unknown> = {}) => ({
  name: "Bash",
  input: { command: "pnpm test", run_in_background: true, ...input },
});

it("does not wait for a watcher that never ends, but stops it with the session", async () => {
  const { commands, session, turn, start } = setup({
    t1: { name: "Monitor", input: { command: "tail -f log", persistent: true } },
    t2: bash(),
  });
  await start("persistent", "t1");
  await start("ambient", "t2", { ambient: true });
  expect(commands.tracks(turn)).toBe(false);
  await commands.stopAll("cancelled");
  expect(session.query.stopTask.mock.calls.flat()).toEqual(["persistent", "ambient"]);
});

it("stops waiting for a command that turns into a watcher", async () => {
  const { commands, turn, start } = setup({ t1: bash() });
  await start("server", "t1");
  expect(commands.hasLive(turn)).toBe(true);
  commands.levelChanged([{ task_id: "server", ambient: true }]);
  expect(commands.hasLive(turn)).toBe(false);
});

it("waits for every command and settles once the session stays quiet", async () => {
  const { commands, session, turn, settle, start } = setup({ t1: bash(), t2: bash() });
  await start("a", "t1");
  await start("b", "t2");
  await commands.taskNotified({ task_id: "a", status: "completed" });
  commands.settleWhenQuiet(turn, settle);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(settle).not.toHaveBeenCalled();
  await commands.taskNotified({ task_id: "b", status: "completed" });
  commands.settleWhenQuiet(turn, settle);
  await vi.advanceTimersByTimeAsync(1_000);
  session.lastSessionState = "running";
  commands.activity();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(settle).not.toHaveBeenCalled();
  session.lastSessionState = "idle";
  commands.settleWhenQuiet(turn, settle);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(settle).toHaveBeenCalledOnce();
});

it("settles when the end of a command is only visible in the task list", async () => {
  const { commands, turn, settle, start } = setup({ t1: bash() });
  await start("a", "t1");
  commands.levelChanged([{ task_id: "a" }]);
  commands.levelChanged([]);
  commands.settleWhenQuiet(turn, settle);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(settle).toHaveBeenCalledOnce();
});

it.each([
  ["without a timeout", {}, 0.5 * HOUR_MS],
  ["with a long timeout", { timeout: 5 * HOUR_MS }, 5 * HOUR_MS],
  ["with the longest timeout a timer allows", { timeout: 2_147_483_647 }, 2_147_483_647],
])("enforces the limit of a command %s", async (_name, input, limitMs) => {
  const { commands, session, published, start } = setup({ t1: bash(input) });
  await start("a", "t1");
  expect(published[0]).toMatchObject({ state: "running", command: "pnpm test", remainingMs: limitMs });
  await vi.advanceTimersByTimeAsync(limitMs);
  expect(session.query.stopTask).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_001);
  expect(session.query.stopTask).toHaveBeenCalledWith("a");
  expect(published.at(-1)).toMatchObject({ state: "stopped", stopCause: "time_limit" });
  expect(commands.commands.size).toBe(0);
});

it("gives a command moved to the background thirty minutes from that moment", async () => {
  const { commands, published, start } = setup({ t1: bash({ run_in_background: undefined, timeout: 5 * HOUR_MS }) });
  await start("a", "t1", { is_backgrounded: false });
  expect(published).toEqual([]);
  await commands.toolResult([], { taskId: "a", toolCallId: "t1", outputFilePath: "/tasks/a.output" });
  expect(published).toEqual([expect.objectContaining({ remainingMs: 0.5 * HOUR_MS, outputFile: "/tasks/a.output" })]);
});

it("reads the output of a PowerShell command and does not report a stop the agent asked for", async () => {
  vi.useRealTimers();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cf-tail-"));
  try {
    const outputFile = path.join(root, "a.output");
    await fs.writeFile(outputFile, `${"x".repeat(40_000)}\nlast line\n`);
    const { commands, published, start } = setup({
      t1: { name: "PowerShell", input: { command: "pnpm test", run_in_background: true } },
      t2: bash(),
    });
    await start("a", "t1");
    await start("b", "t2");
    await commands.toolResult([{
      type: "tool_result", tool_use_id: "t1",
      content: `Command running in background with ID: a. Output is being written to: ${outputFile}. You will be notified when it completes.`,
    }]);
    await commands.taskNotified({ task_id: "b", status: "stopped", summary: "Checks" });
    expect(published.at(-1)).toMatchObject({ id: "b", state: "finished" });
    await commands.stopAll("cancelled");
    expect(published.at(-1)).toMatchObject({ id: "a", state: "stopped", stopCause: "cancelled", outputFile });
    expect(published.at(-1)?.outputTail).toMatch(/last line\n$/);
    expect(String(published.at(-1)?.outputTail).length).toBeLessThanOrEqual(16_384);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("does nothing unless CorpForge asks for it", async () => {
  const { commands, turn, published, start } = setup({ t1: bash() }, false);
  await start("a", "t1");
  expect(commands.tracks(turn)).toBe(false);
  expect(published).toEqual([]);
});
