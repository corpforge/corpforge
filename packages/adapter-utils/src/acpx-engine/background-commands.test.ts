import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createAcpxBackgroundCommandTracker,
  describeStoppedAcpxBackgroundCommands,
  summarizeStoppedAcpxBackgroundCommands,
  type AcpxBackgroundCommandUpdate,
} from "./background-commands.js";
import { sessionCodec } from "./session-codec.js";

const MINUTE_MS = 60_000;
const SILENCE_ALARM_MS = 5 * MINUTE_MS;
const LOG_FLUSH_MS = MINUTE_MS;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup(readLocalOutput = false) {
  const logs: Array<{ at: number; text: string }> = [];
  const startedAt = Date.now();
  const tracker = createAcpxBackgroundCommandTracker({
    onLog: async (_stream, text) => { logs.push({ at: Date.now() - startedAt, text }); },
    redact: (text) => text.replaceAll("s3cret", "***"),
    readLocalOutput,
  });
  return { tracker, logs };
}

const update = (overrides: Partial<AcpxBackgroundCommandUpdate> = {}): AcpxBackgroundCommandUpdate => ({
  id: "a", state: "waiting", command: "pnpm test --token s3cret", elapsedMs: 0, remainingMs: 60 * MINUTE_MS, ...overrides,
});

it("keeps the silence alarm quiet until the declared limit, then lets it work", async () => {
  const { tracker, logs } = setup();
  tracker.observe(update());
  expect(logs[0]?.text).toMatch(/Waiting for background command "pnpm test --token \*\*\*" until \d{4}-/);
  await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE_MS);
  const gaps = logs.slice(1).map((entry, index) => entry.at - logs[index]!.at);
  expect(Math.max(...gaps) + LOG_FLUSH_MS).toBeLessThan(SILENCE_ALARM_MS);
  expect(logs.at(-1)!.at).toBeGreaterThanOrEqual(59 * MINUTE_MS);
  expect(logs.at(-1)!.at).toBeLessThanOrEqual(62 * MINUTE_MS);
});

it("goes quiet when the command ends", async () => {
  const { tracker, logs } = setup();
  tracker.observe(update());
  tracker.observe(update({ state: "finished" }));
  const count = logs.length;
  await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);
  expect(logs).toHaveLength(count);
  expect(await tracker.evidence({ cause: "run_stopped", detail: "Stopped" })).toBeNull();
});

it("records a command the runtime never reported as ended", async () => {
  vi.useRealTimers();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cf-tracker-"));
  try {
    const outputFile = path.join(root, "a.output");
    await fs.writeFile(outputFile, `${"x".repeat(30_000)}\nlast s3cret line\n`);
    const { tracker } = setup(true);
    tracker.observe(update({ state: "running", outputFile }));
    const evidence = await tracker.evidence({ cause: "channel_lost", detail: "Channel lost with s3cret." });
    expect(evidence).toMatchObject({
      kind: "acp_background_command_stopped",
      stopped: true,
      stopReason: "unmanaged_background_task_stopped",
      jobs: [{ command: "pnpm test --token ***", cause: "channel_lost", causeDetail: "Channel lost with ***.", outputFile }],
    });
    expect(evidence!.jobs[0]!.outputTail).toMatch(/last \*\*\* line$/);
    expect(evidence!.jobs[0]!.outputTail!.length).toBeLessThanOrEqual(4_000);
    expect(summarizeStoppedAcpxBackgroundCommands(evidence!).length).toBeLessThan(1_200);
    const note = describeStoppedAcpxBackgroundCommands(evidence!);
    expect(sessionCodec.deserialize(sessionCodec.serialize({ acpSessionId: "s", stoppedBackgroundCommands: note })))
      .toMatchObject({ stoppedBackgroundCommands: note });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps the cause the runtime gave for its own stops", async () => {
  const { tracker } = setup();
  tracker.observe(update({ state: "stopped", stopCause: "time_limit", outputTail: "progress" }));
  tracker.observe(update({ id: "b", state: "stopped", stopCause: "cancelled" }));
  const evidence = await tracker.evidence({ cause: "run_stopped", detail: "Cancelled due to budget pause" });
  expect(evidence?.jobs).toMatchObject([
    { id: "a", cause: "time_limit", outputTail: "progress" },
    { id: "b", cause: "run_stopped", causeDetail: "Cancelled due to budget pause", outputTail: null },
  ]);
});
