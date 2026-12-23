import { describe, expect, it, vi } from "vitest";
import { findRemainingLocalProcesses } from "./remaining-local-processes.js";
import type { WindowsProcess } from "./windows-process-snapshot.js";

const ENTERED = new Date("2026-11-07T10:00:00.000Z");
const at = (seconds: number) => new Date(ENTERED.getTime() + seconds * 1_000);
const ended = (ownsGroup = false) => ({ since: ENTERED, processes: [{ pid: 100, startedAt: at(1), ownsGroup }] });
const desktop: Array<[number, number, Date | null]> = [[0, 0, null], [4, 0, null], [10, 4, at(-900)], [20, 9, at(-800)], [30, 20, at(3)]];

describe("remaining local processes on Windows", () => {
  const remaining = async (rows: Array<[number, number, Date | null]>) => {
    const table = new Map<number, WindowsProcess>([...desktop, ...rows].map(([pid, parentPid, startedAt]) => [pid, { parentPid, startedAt }]));
    return (await findRemainingLocalProcesses(ended(), { platform: "win32", readTable: async () => table }))!
      .map(process => [process.pid, process.startedAt]);
  };

  it.each([
    ["nothing on an ordinary desktop", [], []],
    ["a child of an ended process", [[101, 100, at(2)]], [101]],
    ["a grandchild whose parent also ended", [[102, 101, at(2)]], [102]],
    ["the descendants of an orphan", [[102, 101, at(2)], [103, 102, at(3)], [104, 103, at(4)]], [102, 103, 104]],
    ["a process whose parent PID belongs to a newer process", [[102, 101, at(2)], [101, 30, at(5)]], [102]],
    ["a process without a start time whose parent is gone", [[102, 101, null]], [102]],
    ["a process that started within the clock tolerance", [[102, 101, at(-0.5)]], [102]],
    ["no orphan that started before the adapter", [[102, 101, at(-60)]], []],
  ] as Array<[string, Array<[number, number, Date | null]>, number[]]>)("finds %s", async (_label, rows, expected) => {
    const starts = new Map(rows.map(([pid, , startedAt]) => [pid, startedAt]));
    expect(await remaining(rows)).toEqual(expected.map(pid => [pid, starts.get(pid)]));
  });

  it("has no proof when the process list cannot be read", async () => {
    expect(await findRemainingLocalProcesses(ended(), { platform: "win32", readTable: async () => { throw new Error("timed out"); } })).toBeNull();
  });
});

describe("remaining local processes on POSIX", () => {
  const posix = (ownsGroup: boolean, groupExists: boolean) =>
    findRemainingLocalProcesses(ended(ownsGroup), { platform: "linux", processGroupExists: () => groupExists });

  it("needs an own process group and reports the group while it exists", async () => {
    expect(await posix(false, false)).toBeNull();
    expect(await posix(true, false)).toEqual([]);
    expect(await posix(true, true)).toEqual([{ pid: 100, startedAt: at(1), processGroupId: 100 }]);
  });
});

it.each(["win32", "linux"] as const)("does not inspect %s when no process was launched", async platform => {
  const readTable = vi.fn(), processGroupExists = vi.fn();
  expect(await findRemainingLocalProcesses({ since: ENTERED, processes: [] }, { platform, readTable, processGroupExists })).toEqual([]);
  expect(readTable).not.toHaveBeenCalled();
  expect(processGroupExists).not.toHaveBeenCalled();
});
