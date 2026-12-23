import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { runLocalCommandProbe } from "./local-command-probe.js";
import { createLocalProcessLedger, recordReusedLocalProcess } from "./local-process-ledger.js";

const posix = process.platform !== "win32";
const keepAlive = ["-e", "setTimeout(() => undefined, 60000)"];
const startLiveProcess = () => spawn(process.execPath, keepAlive, { stdio: "ignore" });

describe("local process ledger", () => {
  it("proves that an execution without processes left none", async () => {
    const ledger = createLocalProcessLedger();
    await ledger.observe(async () => { await Promise.resolve(); });
    expect(ledger.endedProcesses()).toBeNull();
    ledger.finish();
    expect(ledger.endedProcesses()?.processes).toEqual([]);
  });

  it("observes a process that starts after asynchronous work and waits for its exit", async () => {
    const ledger = createLocalProcessLedger();
    const before = Date.now();
    const child = await ledger.observe(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return startLiveProcess();
    });
    ledger.finish();
    expect(ledger.endedProcesses()).toBeNull();
    child.kill("SIGKILL");
    await once(child, "exit");
    const ended = ledger.endedProcesses()!;
    expect(ended.processes).toEqual([{ pid: child.pid, startedAt: expect.any(Date), ownsGroup: false }]);
    expect(ended.processes[0]!.startedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(ended.since.getTime()).toBeLessThanOrEqual(ended.processes[0]!.startedAt.getTime());
  });

  it("accepts a launch that the operating system rejected", async () => {
    const ledger = createLocalProcessLedger();
    const child = ledger.observe(() => spawn("corpforge-missing-provider-command"));
    await once(child, "error");
    ledger.finish();
    expect(ledger.endedProcesses()?.processes).toEqual([]);
  });

  it("knows whether a process created its own group", async () => {
    const ledger = createLocalProcessLedger();
    await ledger.observe(async () => {
      await promisify(execFile)(process.execPath, ["-e", ""]);
      await runLocalCommandProbe(process.execPath, ["-e", ""], { timeoutMs: 20_000 });
    });
    ledger.finish();
    expect(ledger.endedProcesses()!.processes.map(ended => ended.ownsGroup)).toEqual([false, posix]);
  });

  it("keeps the processes of concurrent executions apart", async () => {
    const first = createLocalProcessLedger(), second = createLocalProcessLedger();
    const child = first.observe(startLiveProcess);
    second.observe(() => undefined);
    first.finish();
    second.finish();
    expect(first.endedProcesses()).toBeNull();
    expect(second.endedProcesses()?.processes).toEqual([]);
    child.kill("SIGKILL");
    await once(child, "exit");
  });

  it("includes a reused process with its original start and refuses one that it cannot identify", async () => {
    const child = startLiveProcess();
    await once(child, "spawn");
    await new Promise(resolve => setTimeout(resolve, 20));
    const reused = createLocalProcessLedger(), unidentified = createLocalProcessLedger();
    const entered = Date.now();
    reused.observe(() => recordReusedLocalProcess(child));
    reused.finish();
    expect(reused.endedProcesses()).toBeNull();
    child.kill("SIGKILL");
    await once(child, "exit");
    expect(reused.endedProcesses()!.since.getTime()).toBeLessThan(entered);
    unidentified.observe(() => recordReusedLocalProcess(undefined));
    unidentified.finish();
    expect(unidentified.endedProcesses()).toBeNull();
  });

  it("loses its proof when a process starts after the execution finished", async () => {
    const ledger = createLocalProcessLedger();
    let start!: () => void;
    const late = ledger.observe(() => new Promise<void>(resolve => { start = resolve; }).then(startLiveProcess));
    ledger.finish();
    const listener = vi.fn();
    ledger.onInvalidated(listener);
    expect(ledger.endedProcesses()).not.toBeNull();
    start();
    const child = await late;
    expect(listener).toHaveBeenCalledOnce();
    child.kill("SIGKILL");
    await once(child, "exit");
    expect(ledger.endedProcesses()).toBeNull();
    const afterwards = vi.fn();
    ledger.onInvalidated(afterwards);
    expect(afterwards).toHaveBeenCalledOnce();
  });
});

describe("local command probe", () => {
  it("returns the output and rejects a failed or missing command", async () => {
    await expect(runLocalCommandProbe(process.execPath, ["-p", "'version 1.2.3'"], { timeoutMs: 20_000 })).resolves.toContain("version 1.2.3");
    await expect(runLocalCommandProbe(process.execPath, ["-e", "process.exit(3)"], { timeoutMs: 20_000 })).rejects.toThrow("exited with 3");
    await expect(runLocalCommandProbe("corpforge-missing-provider-command", [], { timeoutMs: 20_000 })).rejects.toThrow("ENOENT");
  });

  it("stops a command that exceeds its time", async () => {
    const ledger = createLocalProcessLedger();
    await expect(ledger.observe(() => runLocalCommandProbe(process.execPath, keepAlive, { timeoutMs: 100 }))).rejects.toThrow("timed out");
    ledger.finish();
    expect(ledger.endedProcesses()?.processes).toHaveLength(1);
  });

  it.runIf(posix)("stops the whole process group of a command that exceeds its time", async () => {
    const ledger = createLocalProcessLedger();
    const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']); setTimeout(() => {}, 60000)";
    await expect(ledger.observe(() => runLocalCommandProbe(process.execPath, ["-e", script], { timeoutMs: 1_000 }))).rejects.toThrow("timed out");
    ledger.finish();
    const [ended] = ledger.endedProcesses()!.processes;
    await vi.waitFor(() => expect(() => process.kill(-ended!.pid, 0)).toThrow("ESRCH"));
  });
});
