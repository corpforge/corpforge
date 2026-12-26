import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_VOLUME_WAIT_MS, localDirectoryExists } from "./local-volume.js";

const folder = path.resolve("volume-fixture", "worktree");
const root = path.parse(folder).root;
const directory = { isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>;

function mountedWhen(volume: () => boolean, folderExists: () => boolean) {
  vi.spyOn(fs, "stat").mockImplementation((async (value: unknown) => {
    if (volume() && (value === root || folderExists())) return directory;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  }) as typeof fs.stat);
}

async function timed(check: Promise<boolean>) {
  const startedAt = Date.now();
  let result: { exists: boolean; waitedMs: number } | undefined;
  void check.then((exists) => { result = { exists, waitedMs: Date.now() - startedAt }; });
  for (let step = 0; !result && step < 1_000; step++) await vi.advanceTimersByTimeAsync(100);
  return result!;
}

describe("local volume wait", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(async () => {
    mountedWhen(() => true, () => false);
    await localDirectoryExists(folder);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("finds a folder whose volume comes back 8 seconds later", async () => {
    const backAt = Date.now() + 8_000;
    mountedWhen(() => Date.now() >= backAt, () => true);
    const { exists, waitedMs } = await timed(localDirectoryExists(folder));
    expect(exists).toBe(true);
    expect(waitedMs).toBeGreaterThanOrEqual(8_000);
    expect(waitedMs).toBeLessThan(10_000);
  });

  it("reports a deleted folder at once when its volume is present", async () => {
    mountedWhen(() => true, () => false);
    expect(await timed(localDirectoryExists(folder))).toEqual({ exists: false, waitedMs: 0 });
  });

  it("stops waiting for a volume that does not come back, and shares that wait", async () => {
    mountedWhen(() => false, () => true);
    const first = await timed(localDirectoryExists(folder));
    expect(first.exists).toBe(false);
    expect(first.waitedMs).toBeGreaterThanOrEqual(LOCAL_VOLUME_WAIT_MS);
    expect(first.waitedMs).toBeLessThan(LOCAL_VOLUME_WAIT_MS + 1_000);
    const second = await timed(localDirectoryExists(folder));
    expect(second.exists).toBe(false);
    expect(second.waitedMs).toBeLessThan(1_000);
  });

  it("stops waiting for a volume whose probe never answers", async () => {
    vi.spyOn(fs, "stat").mockImplementationOnce((async () => { throw new Error("EIO"); }) as typeof fs.stat)
      .mockImplementation((() => new Promise(() => {})) as unknown as typeof fs.stat);
    const { exists, waitedMs } = await timed(localDirectoryExists(folder));
    expect(exists).toBe(false);
    expect(waitedMs).toBeLessThan(LOCAL_VOLUME_WAIT_MS + 1_000);
  });
});
