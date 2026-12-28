import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { interruptLocalVolumeWaits, LOCAL_VOLUME_WAIT_MS, waitForLocalVolumes } from "./local-volume.js";

const folder = path.resolve("volume-fixture", "worktree");
const present = {} as Awaited<ReturnType<typeof fs.stat>>;
const absent = () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

async function timed<T>(wait: Promise<T>) {
  const startedAt = Date.now();
  let settled: { value?: T; error?: unknown; waitedMs: number } | undefined;
  void wait.then((value) => { settled = { value, waitedMs: Date.now() - startedAt }; },
    (error: unknown) => { settled = { error, waitedMs: Date.now() - startedAt }; });
  for (let step = 0; !settled && step < 1_000; step++) await vi.advanceTimersByTimeAsync(100);
  return settled!;
}

describe("local volume wait", () => {
  let answerHung: Array<() => void>;
  beforeEach(() => { vi.useFakeTimers(); answerHung = []; });
  afterEach(async () => {
    for (const answer of answerHung) answer();
    vi.spyOn(fs, "stat").mockResolvedValue(present);
    await vi.advanceTimersByTimeAsync(0);
    await waitForLocalVolumes([folder]);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const hang = () => vi.spyOn(fs, "stat").mockImplementation((() => new Promise(resolve => {
    answerHung.push(() => resolve(present));
  })) as unknown as typeof fs.stat);

  it("does not wait for a volume that is present", async () => {
    vi.spyOn(fs, "stat").mockResolvedValue(present);
    expect(await timed(waitForLocalVolumes([folder, null, undefined]))).toEqual({ value: "present", waitedMs: 0 });
  });

  it("continues when the volume comes back 8 seconds later", async () => {
    const backAt = Date.now() + 8_000;
    vi.spyOn(fs, "stat").mockImplementation((() => Date.now() >= backAt ? Promise.resolve(present) : absent()) as typeof fs.stat);
    const { value, waitedMs } = await timed(waitForLocalVolumes([folder]));
    expect(value).toBe("present");
    expect(waitedMs).toBeGreaterThanOrEqual(8_000);
    expect(waitedMs).toBeLessThan(10_000);
  });

  it("stops waiting for a volume that does not come back, and does not wait for it again", async () => {
    vi.spyOn(fs, "stat").mockImplementation(absent as typeof fs.stat);
    const first = await timed(waitForLocalVolumes([folder]));
    expect(first.value).toBe("absent");
    expect(first.waitedMs).toBeGreaterThanOrEqual(LOCAL_VOLUME_WAIT_MS);
    expect(first.waitedMs).toBeLessThan(LOCAL_VOLUME_WAIT_MS + 1_000);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await timed(waitForLocalVolumes([folder]))).toEqual({ value: "absent", waitedMs: 0 });
  });

  it("keeps most of the wait when the computer sleeps during it", async () => {
    let mounted = false;
    vi.spyOn(fs, "stat").mockImplementation((() => mounted ? Promise.resolve(present) : absent()) as typeof fs.stat);
    const waiting = waitForLocalVolumes([folder]);
    await vi.advanceTimersByTimeAsync(2_000);
    vi.setSystemTime(Date.now() + 11 * 3_600_000);
    await vi.advanceTimersByTimeAsync(8_000);
    mounted = true;
    expect((await timed(waiting)).value).toBe("present");
  });

  it("sends one probe for several runs while it does not answer", async () => {
    const stat = hang();
    const waits = await timed(Promise.all([folder, folder, path.join(folder, "nested"), folder]
      .map(value => waitForLocalVolumes([value, value]))));
    expect(waits.value).toEqual(["unresponsive", "unresponsive", "unresponsive", "unresponsive"]);
    expect(waits.waitedMs).toBeLessThan(LOCAL_VOLUME_WAIT_MS + 1_000);
    expect((await timed(waitForLocalVolumes([folder]))).value).toBe("unresponsive");
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it("does not probe or wait for a network path", async () => {
    const stat = hang();
    expect(await timed(waitForLocalVolumes(["\\\\server\\share\\repo", "//server/share/repo"])))
      .toEqual({ value: "present", waitedMs: 0 });
    expect(stat).not.toHaveBeenCalled();
  });

  it.each([["absent", false], ["unresponsive", true]] as const)("ends the wait for an %s volume when the run or the server stops", async (_label, hung) => {
    if (hung) hang(); else vi.spyOn(fs, "stat").mockImplementation(absent as typeof fs.stat);
    const run = new AbortController();
    const stopped = waitForLocalVolumes([folder], run.signal).catch((error: Error) => error.message);
    const closed = waitForLocalVolumes([folder]).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(2_000);
    run.abort(new Error("lease lost"));
    expect(await timed(stopped)).toEqual({ value: "lease lost", waitedMs: 0 });
    interruptLocalVolumeWaits(new Error("server_shutdown"));
    expect(await timed(closed)).toEqual({ value: "server_shutdown", waitedMs: 0 });
  });

  it("lets a stopped run settle on a volume that is present", async () => {
    vi.spyOn(fs, "stat").mockResolvedValue(present);
    expect(await waitForLocalVolumes([folder], AbortSignal.abort(new Error("stopped")))).toBe("present");
  });
});
