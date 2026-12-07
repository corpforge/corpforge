import { expect, vi } from "vitest";

/**
 * Waits for background work give up after at least this long.
 *
 * `vi.waitFor` and `expect.poll` give up after 1s by default, and many tests ask
 * for a few seconds. A loaded CI runner exceeds such budgets, so the same test
 * passes or fails with the speed of the machine. A wait still returns as soon as
 * its condition holds: the budget only decides how long a real failure takes.
 */
export const TEST_WAIT_FLOOR_MS = 30_000;

type WaitOptions = { timeout?: number; interval?: number };

function withFloor<T extends WaitOptions>(options: T | number | undefined): T {
  const given = (typeof options === "number" ? { timeout: options } : options ?? {}) as T;
  return { ...given, timeout: Math.max(given.timeout ?? 0, TEST_WAIT_FLOOR_MS) };
}

const waitFor = vi.waitFor;
vi.waitFor = ((callback, options) => waitFor(callback, withFloor(options))) as typeof vi.waitFor;

const poll = expect.poll;
expect.poll = ((actual, options) => poll(actual, withFloor(options))) as typeof expect.poll;
