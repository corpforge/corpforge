import { formatEmbeddedPostgresError } from "@corpforge/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { classifyServerFailure, createRestartPolicy, MAX_RESTART_ATTEMPTS } from "../../../desktop/src/restart-policy.mjs";

const classifyFailure = classifyServerFailure as (failure: { errorCode?: string; message?: string }) => string;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function desktopCause(error: unknown, exitCode?: number | null) {
  const failure = formatEmbeddedPostgresError(error, { fallbackMessage: "Failed to start embedded PostgreSQL", recentLogs: [], exitCode });
  return classifyFailure({ errorCode: (failure as NodeJS.ErrnoException).code, message: failure.message });
}

function desktop() {
  const gaveUp: unknown[] = [];
  const policy = createRestartPolicy({
    restart: () => {}, onWaiting: () => {}, onGaveUp: (failure: unknown) => gaveUp.push(failure),
  });
  return { policy, gaveUp };
}

it("keeps trying when PostgreSQL cannot be launched during a memory shortage", () => {
  const { policy, gaveUp } = desktop();
  policy.started();
  policy.serverExited({ cause: "memory" });
  for (let index = 0; index < MAX_RESTART_ATTEMPTS * 3; index += 1) {
    policy.startFailed({ cause: desktopCause(Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" })) });
  }
  expect(gaveUp).toEqual([]);
});

it("waits for memory when PostgreSQL exits with a memory code and writes nothing", () => {
  const { policy, gaveUp } = desktop();
  policy.startFailed({ cause: desktopCause(undefined, 0xc000012d) });
  expect(gaveUp).toEqual([]);
  expect(policy.isRecovering()).toBe(true);
  policy.cancel();
});
