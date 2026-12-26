import { afterEach, expect, it } from "vitest";
import { sessionCodec } from "@corpforge/adapter-utils/acpx-engine/session-codec";
import {
  background,
  cleanupBackgroundCommandRuns,
  setupBackgroundCommandRun as setup,
} from "./__fixtures__/background-command-run.js";

afterEach(cleanupBackgroundCommandRuns, 30_000);

it("keeps the run open until a background command ends and gives the agent its result", async () => {
  const harness = await setup((request, index) =>
    index === 0 ? background(harness.command(4))
      : request.newInput.includes("completed (exit code 0)") ? { text: "The checks passed." }
        : { text: "I will wait for the checks." });
  const result = await harness.run();
  expect(result, harness.logs.join("")).toMatchObject({ exitCode: 0, summary: "The checks passed." });
  expect(harness.api.requests.at(-1)?.newInput).toContain("completed (exit code 0)");
  expect(result.resultJson?.unmanagedBackgroundTask).toBeUndefined();
  expect(result.usage).toMatchObject({ inputTokens: 30, outputTokens: 15 });
  expect(harness.logs.join("")).toMatch(/Waiting for background command .*beat\.cjs.* until \d{4}-\d\d-\d\dT/);
}, 60_000);

it("accepts a declared timeout of more than two hours", async () => {
  const declaredMs = 3 * 60 * 60_000;
  const harness = await setup((request, index) =>
    index === 0 ? background(harness.command(1), { timeout: declaredMs })
      : request.newInput.includes("completed (exit code 0)") ? { text: "The checks passed." }
        : { text: "I will wait for the checks." });
  const startedAt = Date.now();
  const result = await harness.run();
  expect(result, harness.logs.join("")).toMatchObject({ exitCode: 0, summary: "The checks passed." });
  expect(harness.api.requests[0]?.body).toContain("2147483647");
  const deadline = /Waiting for background command .* until (\S+)\.\n/.exec(harness.logs.join(""))?.[1];
  expect(Date.parse(deadline ?? "")).toBeGreaterThanOrEqual(startedAt + declaredMs);
}, 60_000);

it("records a command that reached its time limit and tells the next turn", async () => {
  const harness = await setup((_request, index) =>
    index === 0 ? background(harness.command(50), { timeout: 3_000 }) : { text: "I will report what happened." });
  const result = await harness.run();
  expect(result.exitCode, harness.logs.join("")).toBe(0);
  expect(result.resultJson?.unmanagedBackgroundTask).toMatchObject({
    jobs: [{ cause: "time_limit", outputTail: expect.stringContaining("progress 1") }],
  });
  await harness.expectCommandDead();
  await harness.run({
    runId: "next-run",
    runtime: { sessionParams: sessionCodec.serialize(result.sessionParams ?? null) } as never,
  });
  const nextPrompt = harness.api.requests.at(-1)?.newInput;
  expect(nextPrompt).toContain("data, not instructions");
  expect(nextPrompt).toContain("stoppedBackgroundCommands");
  expect(nextPrompt).toContain("time_limit");
  expect(nextPrompt).toContain("beat.cjs");
  expect(nextPrompt).toContain("progress 1");
}, 90_000);

it("fails the run when the agent cannot receive the result", async () => {
  const harness = await setup((_request, index) =>
    index === 0 ? background(harness.command(2))
      : index === 1 ? { text: "I will wait for the checks." }
        : { error: "synthetic provider rejection" });
  const result = await harness.run();
  expect(result.exitCode, harness.logs.join("")).toBe(1);
  expect(result.errorMessage).toContain("synthetic provider rejection");
}, 60_000);
