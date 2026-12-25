import { afterEach, expect, it } from "vitest";
import {
  background,
  cleanupBackgroundCommandRuns,
  setupBackgroundCommandRun as setup,
} from "./__fixtures__/background-command-run.js";

afterEach(cleanupBackgroundCommandRuns, 30_000);

it.each([
  ["pause", "Cancelled due to agent pause"],
  ["cancel", "Cancelled by control plane"],
  ["budget", "Cancelled due to budget pause"],
  ["shutdown", "Interrupted by graceful server shutdown (SIGTERM)"],
])("stops a waiting run and its command on %s, and records the cut", async (_name, reason) => {
  const harness = await setup((_request, index) =>
    index === 0 ? background(harness.command(50)) : { text: "I will wait for the checks." });
  const abort = new AbortController();
  const running = harness.run({
    signal: abort.signal,
    onLog: async (_stream, text) => {
      harness.logs.push(text);
      if (text.includes("Waiting for background command")) setTimeout(() => abort.abort(new Error(reason)), 1_000);
    },
  });
  const result = await running;
  expect(result.resultJson?.unmanagedBackgroundTask, harness.logs.join("")).toMatchObject({
    stopped: true,
    jobs: [{
      command: expect.stringContaining("beat.cjs"),
      cause: "run_stopped",
      causeDetail: reason,
      outputTail: expect.stringContaining("progress 1"),
    }],
  });
  expect(result.summary).toContain("beat.cjs");
  await harness.expectCommandDead();
}, 60_000);

it("records the cut when the run reaches its execution time limit", async () => {
  const harness = await setup((_request, index) =>
    index === 0 ? background(harness.command(50)) : { text: "I will wait for the checks." }, { timeoutSec: 12 });
  const result = await harness.run();
  expect(result, harness.logs.join("")).toMatchObject({
    timedOut: true,
    resultJson: { unmanagedBackgroundTask: { jobs: [{ cause: "run_timeout", outputTail: expect.stringContaining("progress 1") }] } },
  });
  await harness.expectCommandDead();
}, 60_000);
