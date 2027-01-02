import { installDatabaseWorkSignals } from "../../../packages/db/src/work-signals.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { registerProviderLimitConfirmationWork } from "../services/heartbeat/provider-limit-confirmation-work.js";

const HOUR = 60 * 60_000;
let coordinator: ReturnType<typeof createDeliveryWorkCoordinator>;

function start(overrides: { admitted?: boolean; suppressed?: boolean; companies?: () => Promise<string[]> } = {}) {
  const state = { admitted: overrides.admitted ?? true, suppressed: overrides.suppressed ?? false };
  const onError = vi.fn();
  const unsubscribe = vi.fn();
  let refresh = () => {};
  const owner = {
    listConfirmedCompanies: vi.fn(async (companyId?: string) => (await (overrides.companies ?? (async () => ["company"]))())
      .filter(id => !companyId || id === companyId)),
    resumeConfirmed: vi.fn(async (_companyId: string): Promise<{ failed: number; limitedUntil?: Date | null }> => ({ failed: 0 })),
    schedulingSuppressed: vi.fn(async () => state.suppressed),
    subscribeRefresh: (listener: () => void) => { refresh = listener; return unsubscribe; },
  };
  coordinator = createDeliveryWorkCoordinator({ canRun: () => true, onError,
    owner: installDatabaseWorkSignals({ execute: vi.fn(async () => []), transaction: vi.fn(async () => undefined) }) });
  const worker = registerProviderLimitConfirmationWork(coordinator, owner, () => state.admitted);
  return { invalidate: worker.invalidate, owner, onError, state, unsubscribe, refresh: () => refresh(), ready: worker.ready };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => { await coordinator.stop(); vi.useRealTimers(); });

it("resumes each company once and then stays quiet", async () => {
  const work = start({ companies: async () => ["one", "two"] });
  await work.ready;
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(work.owner.resumeConfirmed.mock.calls).toEqual([["one"], ["two"]]);
  expect(work.owner.listConfirmedCompanies).toHaveBeenCalledOnce();
  expect(coordinator.nextWakeAt()).toBeNull();
});

it("reads nothing while work is not admitted and resumes after the refresh", async () => {
  const work = start({ admitted: false });
  await work.ready;
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(work.owner.listConfirmedCompanies).not.toHaveBeenCalled();
  work.state.admitted = true;
  work.refresh();
  await vi.advanceTimersByTimeAsync(1);
  expect(work.owner.resumeConfirmed).toHaveBeenCalledOnce();
});

it("does not start work while scheduling is suppressed", async () => {
  const work = start({ suppressed: true });
  await work.ready;
  expect(work.owner.resumeConfirmed).not.toHaveBeenCalled();
  work.state.suppressed = false;
  work.refresh();
  await vi.advanceTimersByTimeAsync(2000);
  expect(work.owner.resumeConfirmed).toHaveBeenCalledOnce();
});

it("tries again when the companies could not be read", async () => {
  const companies = vi.fn(async () => ["company"]).mockRejectedValueOnce(new Error("database unavailable"));
  const work = start({ companies });
  await work.ready;
  expect(work.owner.resumeConfirmed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(31_000);
  expect(work.owner.resumeConfirmed).toHaveBeenCalledOnce();
  expect(work.onError).toHaveBeenCalled();
});

it("tries again when a wait could not resume, then stays quiet", async () => {
  const work = start();
  work.owner.resumeConfirmed.mockResolvedValueOnce({ failed: 1 });
  await work.ready;
  await vi.advanceTimersByTimeAsync(31_000);
  expect(work.owner.resumeConfirmed).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(work.owner.resumeConfirmed).toHaveBeenCalledTimes(2);
});

it("checks a company again only when the limit of its new account resets", async () => {
  const work = start({ companies: async () => ["one", "two"] });
  work.owner.resumeConfirmed.mockResolvedValueOnce({ failed: 0, limitedUntil: new Date(Date.now() + HOUR) });
  await work.ready;
  await vi.advanceTimersByTimeAsync(HOUR - 1000);
  expect(work.owner.resumeConfirmed.mock.calls).toEqual([["one"], ["two"]]);
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  expect(work.owner.resumeConfirmed.mock.calls).toEqual([["one"], ["two"], ["one"]]);
  expect(coordinator.nextWakeAt()).toBeNull();
});

it("checks only the company whose agent changed", async () => {
  const work = start({ companies: async () => ["one", "two"] });
  await work.ready;
  work.owner.resumeConfirmed.mockClear();
  work.invalidate(JSON.stringify({ companyId: "two" }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(work.owner.resumeConfirmed.mock.calls).toEqual([["two"]]);
});

it("stops listening when the coordinator stops", async () => {
  const work = start();
  await work.ready;
  await coordinator.stop();
  expect(work.unsubscribe).toHaveBeenCalledOnce();
});
