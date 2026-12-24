import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createLocalProcessLedger, recordReusedLocalProcess } from "./local-process-ledger.js";

const startProcess = () => spawn(process.execPath, ["-e", ""], { stdio: "ignore" });

describe("local process ledger", () => {
  it("proves that a finished execution launched nothing", async () => {
    const ledger = createLocalProcessLedger();
    await ledger.observe(async () => { await Promise.resolve(); });
    expect(ledger.provesNoLaunch()).toBe(false);
    ledger.finish();
    expect(ledger.provesNoLaunch()).toBe(true);
  });

  it("accepts a launch that the operating system rejected", async () => {
    const ledger = createLocalProcessLedger();
    const child = ledger.observe(() => spawn("corpforge-missing-provider-command"));
    await once(child, "error");
    ledger.finish();
    expect(ledger.provesNoLaunch()).toBe(true);
  });

  it.each([
    ["succeeded", ["-e", ""], {}],
    ["failed", ["-e", "process.exit(3)"], {}],
    ["timed out", ["-e", "setTimeout(() => undefined, 60000)"], { timeout: 100 }],
  ])("has no proof after asynchronous work launched a process that %s", async (_label, args, options) => {
    const ledger = createLocalProcessLedger();
    await ledger.observe(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      await promisify(execFile)(process.execPath, args, options).catch(() => undefined);
    });
    ledger.finish();
    expect(ledger.provesNoLaunch()).toBe(false);
  });

  it("keeps concurrent executions apart", async () => {
    const first = createLocalProcessLedger(), second = createLocalProcessLedger();
    const child = first.observe(startProcess);
    second.observe(() => undefined);
    first.finish();
    second.finish();
    expect(first.provesNoLaunch()).toBe(false);
    expect(second.provesNoLaunch()).toBe(true);
    await once(child, "exit");
  });

  it("has no proof after an execution reused a process", () => {
    const ledger = createLocalProcessLedger();
    ledger.observe(recordReusedLocalProcess);
    ledger.finish();
    expect(ledger.provesNoLaunch()).toBe(false);
  });

  it("loses its proof when a process starts after the execution finished", async () => {
    const ledger = createLocalProcessLedger();
    let start!: () => void;
    const late = ledger.observe(() => new Promise<void>(resolve => { start = resolve; }).then(startProcess));
    ledger.finish();
    const listener = vi.fn();
    ledger.onInvalidated(listener);
    expect(ledger.provesNoLaunch()).toBe(true);
    start();
    const child = await late;
    expect(listener).toHaveBeenCalledOnce();
    expect(ledger.provesNoLaunch()).toBe(false);
    const afterwards = vi.fn();
    ledger.onInvalidated(afterwards);
    expect(afterwards).toHaveBeenCalledOnce();
    if (child.exitCode === null) await once(child, "exit");
  });
});
