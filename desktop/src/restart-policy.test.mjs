import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyServerFailure, createRestartPolicy } from "./restart-policy.mjs";

const MINUTE = 60_000;

function harness({ restart = () => {} } = {}) {
  let now = 0;
  let timers = [];
  const waits = [];
  const gaveUp = [];
  let restarts = 0;
  const policy = createRestartPolicy({
    restart: () => {
      restarts += 1;
      restart(policy, restarts);
    },
    onWaiting: (wait) => waits.push(wait),
    onGaveUp: (failure) => gaveUp.push(failure),
    now: () => now,
    setTimer: (run, delay) => {
      const timer = { at: now + delay, run };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      timers = timers.filter((entry) => entry !== timer);
    },
  });
  const advance = (milliseconds) => {
    const end = now + milliseconds;
    for (;;) {
      const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers = timers.filter((timer) => timer !== next);
      now = next.at;
      next.run();
    }
    now = end;
  };
  return { policy, advance, waits, gaveUp, restarts: () => restarts, timers: () => timers.length };
}

test("starts the server again after an unexpected exit", () => {
  const h = harness({ restart: (policy) => policy.started() });
  h.policy.started();
  h.policy.serverExited({ cause: "other", detail: "code 0" });
  assert.deepEqual(h.waits, [{ cause: "other", detail: "code 0", attempt: 1, nextAttemptAt: 5_000 }]);
  h.advance(5_000);
  assert.equal(h.restarts(), 1);
  assert.equal(h.timers(), 0);
});

test("gives up after five starts that fail without a memory cause", () => {
  const h = harness({ restart: (policy, attempt) => policy.startFailed({ cause: "other", detail: `failure ${attempt}` }) });
  h.policy.started();
  h.policy.serverExited({ cause: "other", detail: "exit" });
  h.advance(24 * 60 * MINUTE);
  assert.equal(h.restarts(), 5);
  assert.deepEqual(h.gaveUp, [{ cause: "other", detail: "failure 5", attempts: 5 }]);
  assert.deepEqual(h.waits.map((wait, index) => wait.nextAttemptAt - (h.waits[index - 1]?.nextAttemptAt ?? 0)), [
    5_000, 15_000, 45_000, 135_000, 300_000,
  ]);
  assert.equal(h.timers(), 0);
});

test("keeps trying for hours when memory is short, at most five minutes apart", () => {
  const h = harness({
    restart: (policy, attempt) =>
      attempt < 100 ? policy.startFailed({ cause: attempt % 2 ? "memory" : "unclear" }) : policy.started(),
  });
  h.policy.started();
  h.policy.serverExited({ cause: "memory" });
  h.advance(24 * 60 * MINUTE);
  assert.equal(h.restarts(), 100);
  assert.deepEqual(h.gaveUp, []);
  assert.equal(h.waits.at(-1).cause, "memory");
  assert.equal(h.waits.at(-1).nextAttemptAt - h.waits.at(-2).nextAttemptAt, 5 * MINUTE);
  assert.equal(h.timers(), 0);
});

test("bounds damaged data that appears after a memory shortage", () => {
  const h = harness({ restart: (policy, attempt) => policy.startFailed({ cause: attempt <= 10 ? "memory" : "other" }) });
  h.policy.started();
  h.policy.serverExited({ cause: "memory" });
  h.advance(24 * 60 * MINUTE);
  assert.equal(h.gaveUp.length, 1);
  assert.equal(h.restarts(), 16);
});

test("counts from zero only after ten good minutes", () => {
  const stable = harness({ restart: (policy) => policy.started() });
  stable.policy.started();
  for (let index = 0; index < 20; index += 1) {
    stable.advance(11 * MINUTE);
    stable.policy.serverExited({ cause: "other" });
  }
  assert.deepEqual(stable.gaveUp, []);
  assert.ok(stable.waits.every((wait) => wait.attempt === 1));

  const unstable = harness({ restart: (policy) => policy.started() });
  unstable.policy.started();
  for (let index = 0; index < 6; index += 1) {
    unstable.policy.serverExited({ cause: "other" });
    unstable.advance(9 * MINUTE);
  }
  assert.equal(unstable.restarts(), 5);
  assert.equal(unstable.gaveUp.length, 1);
});

test("cancelling a wait leaves no timer and does not restart", () => {
  const h = harness();
  h.policy.started();
  h.policy.serverExited({ cause: "memory" });
  h.policy.cancel();
  assert.equal(h.timers(), 0);
  h.advance(24 * 60 * MINUTE);
  assert.equal(h.restarts(), 0);
});

test("a first start is retried only when memory is short", () => {
  const damaged = harness();
  damaged.policy.startFailed({ cause: "other", detail: "damaged" });
  assert.deepEqual(damaged.gaveUp, [{ cause: "other", detail: "damaged", attempts: 0 }]);
  assert.equal(damaged.policy.isRecovering(), false);

  const memory = harness();
  memory.policy.startFailed({ cause: "memory" });
  assert.equal(memory.waits.length, 1);
  assert.equal(memory.policy.isRecovering(), true);
});

test("classifies how the server failed", () => {
  const cases = [
    [{ databaseWaiting: true, exitCode: 1 }, "memory"],
    [{ errorCode: "EMBEDDED_POSTGRES_OUT_OF_MEMORY", message: "x" }, "memory"],
    [{ errorCode: "ENOMEM", message: "spawn ENOMEM" }, "memory"],
    [{ errorCode: "ERR_MEMORY_ALLOCATION_FAILED", message: "Failed to allocate memory" }, "memory"],
    [{ message: "Array buffer allocation failed" }, "memory"],
    [{ exitCode: 0xc000012d }, "memory"],
    [{ exitCode: 0xe0000008 }, "memory"],
    [{ exitCode: 134, stderr: "\n#\n# Fatal process out of memory: Zone\n#\n" }, "memory"],
    [{ exitCode: 134, stderr: "FATAL ERROR: Committing semi space failed. Allocation failed - JavaScript heap out of memory\n" }, "memory"],
    [{ exitCode: 134, stderr: "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n" }, "other"],
    [{ exitCode: 1, stderr: 'INFO: agent wrote "Fatal process out of memory"\n' }, "unclear"],
    [{ errorCode: "UNKNOWN", message: "spawn UNKNOWN" }, "unclear"],
    [{ errorCode: "EMBEDDED_POSTGRES_UNCLEAR_FAILURE", message: "Failed to start embedded PostgreSQL" }, "unclear"],
    [{ errorCode: "STARTUP_STALLED", message: "The server made no progress" }, "unclear"],
    [{ exitCode: 0 }, "unclear"],
    [{ exitCode: 1 }, "unclear"],
    [{ message: "could not locate a valid checkpoint record" }, "other"],
    [{ databaseError: "could not locate a valid checkpoint record", exitCode: 0 }, "other"],
  ];
  for (const [input, expected] of cases) assert.equal(classifyServerFailure(input), expected, JSON.stringify(input));
});

test("an exit without a cause is bounded when memory was never short", () => {
  const h = harness({ restart: (policy) => policy.startFailed({ cause: "unclear" }) });
  h.policy.started();
  h.policy.serverExited({ cause: "unclear" });
  h.advance(24 * 60 * MINUTE);
  assert.equal(h.restarts(), 5);
  assert.equal(h.gaveUp.length, 1);
});
