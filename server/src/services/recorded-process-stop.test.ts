import { describe, expect, it, vi } from "vitest";
import type { ProcessProbe } from "./owner-proof.js";
import { createRecordedProcessStopProof } from "./recorded-process-stop.js";
import { readWindowsProcessSnapshot, readWindowsProcessTable } from "./windows-process-snapshot.js";

const STARTED = new Date("2026-11-07T10:00:00.000Z");
const after = (ms: number) => new Date(STARTED.getTime() + ms);

function probe(overrides: Partial<ProcessProbe> = {}): ProcessProbe {
  return { bootId: "boot", host: "host", processSpace: "unknown", pidExists: () => true,
    processGroupExists: () => false, readStartedAt: async () => null, ...overrides };
}

function windows(processes: Array<[number, Date | null]>, overrides: Partial<ProcessProbe> = {}) {
  const readSnapshot = vi.fn(async () => new Map(processes));
  return { readSnapshot, stopped: createRecordedProcessStopProof({ platform: "win32", probe: probe(overrides), readSnapshot }) };
}

describe("recorded process stop on Windows", () => {
  it.each([
    ["missing from the snapshot", [], true],
    ["started later", [[42, after(60_000)]], true],
    ["the recorded process", [[42, after(0)]], false],
    ["within the start precision", [[42, after(999)]], false],
    ["started earlier", [[42, after(-60_000)]], false],
    ["without a readable start", [[42, null]], false],
  ] as Array<[string, Array<[number, Date | null]>, boolean]>)("judges a PID %s", async (_label, processes, expected) => {
    expect(await windows(processes).stopped({ pid: 42, startedAt: STARTED })).toBe(expected);
  });

  it("does not accept a present PID without a recorded start", async () => {
    expect(await windows([[42, after(60_000)]]).stopped({ pid: 42, startedAt: null })).toBe(false);
  });

  it("reads one snapshot for many recorded processes", async () => {
    const { readSnapshot, stopped } = windows([[42, after(60_000)]]);
    for (let pid = 40; pid < 60; pid++) expect(await stopped({ pid, startedAt: STARTED })).toBe(true);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  });

  it("does not read a snapshot when the PID is already gone", async () => {
    const { readSnapshot, stopped } = windows([], { pidExists: () => false });
    expect(await stopped({ pid: 42, startedAt: STARTED })).toBe(true);
    expect(readSnapshot).not.toHaveBeenCalled();
  });

  it("keeps waiting when the snapshot fails and does not repeat it", async () => {
    const readSnapshot = vi.fn(async () => { throw new Error("timed out"); });
    const stopped = createRecordedProcessStopProof({ platform: "win32", probe: probe(), readSnapshot });
    expect(await stopped({ pid: 42, startedAt: STARTED })).toBe(false);
    expect(await stopped({ pid: 43, startedAt: STARTED })).toBe(false);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe("recorded process stop on POSIX", () => {
  const posix = (overrides: Partial<ProcessProbe>) => createRecordedProcessStopProof({ platform: "linux", probe: probe(overrides),
    readSnapshot: async () => { throw new Error("unexpected snapshot"); } });

  it("waits for surviving members of a dead process's group", async () => {
    const recorded = { pid: 42, startedAt: STARTED, processGroupId: 42 };
    expect(await posix({ pidExists: () => false, processGroupExists: () => true })(recorded)).toBe(false);
    expect(await posix({ pidExists: () => false })(recorded)).toBe(true);
  });

  it("accepts a reused PID that leads its own group", async () => {
    expect(await posix({ processGroupExists: () => true, readStartedAt: async () => after(60_000) })(
      { pid: 42, startedAt: STARTED, processGroupId: 42 })).toBe(true);
  });
});

describe("Windows process snapshot", () => {
  const own = { pid: process.pid, parentPid: 1, startedAt: "2026-11-07T10:00:00.1234567Z" };

  it("parses start times and keeps unreadable ones apart from missing processes", async () => {
    const snapshot = await readWindowsProcessSnapshot(async () => JSON.stringify([own, { pid: 4, parentPid: 0, startedAt: null }]));
    expect(snapshot.get(process.pid)).toEqual(new Date("2026-11-07T10:00:00.123Z"));
    expect(snapshot.get(4)).toBeNull();
    expect(snapshot.has(5)).toBe(false);
  });

  it.each(["", "[]", "{}", "[{}]", '[{"pid":4,"parentPid":0,"startedAt":null}]', JSON.stringify([{ pid: process.pid, startedAt: null }]), JSON.stringify([own]).slice(0, -4)])(
    "rejects incomplete output: %s", async stdout => {
      await expect(readWindowsProcessSnapshot(async () => stdout)).rejects.toThrow();
    });

  it("falls back to pwsh only when Windows PowerShell is not installed", async () => {
    const missing = vi.fn(async (command: string) => {
      if (command === "powershell.exe") throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return JSON.stringify([own]);
    });
    await readWindowsProcessSnapshot(missing);
    expect(missing.mock.calls.map(([command]) => command)).toEqual(["powershell.exe", "pwsh.exe"]);
    const failing = vi.fn(async () => { throw new Error("timed out"); });
    await expect(readWindowsProcessSnapshot(failing)).rejects.toThrow("timed out");
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform === "win32")("reads the parent of a real process", async () => {
    expect((await readWindowsProcessTable()).get(process.pid)?.parentPid).toBe(process.ppid);
  }, 30_000);

  it.runIf(process.platform === "win32")("reads this process and a protected process from the real system", async () => {
    const snapshot = await readWindowsProcessSnapshot();
    expect(snapshot.get(process.pid)).toBeInstanceOf(Date);
    expect(snapshot.get(4)).toBeInstanceOf(Date);
  }, 30_000);
});
