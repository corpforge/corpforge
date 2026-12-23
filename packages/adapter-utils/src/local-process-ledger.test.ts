import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createLocalProcessLedger, recordReusedLocalProcess } from "./local-process-ledger.js";

const keepAlive = () => spawn(process.execPath, ["-e", "setTimeout(() => undefined, 60000)"], { stdio: "ignore" });

describe("local process ledger", () => {
  it("proves that an execution without processes left none", async () => {
    const ledger = createLocalProcessLedger();
    await ledger.observe(async () => { await Promise.resolve(); });
    expect(ledger.noProcessRemains()).toBe(true);
  });

  it("observes a process that starts after asynchronous work and waits for its exit", async () => {
    const ledger = createLocalProcessLedger();
    const probe = ledger.observe(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      const running = promisify(execFile)(process.execPath, ["-e", ""]);
      expect(ledger.noProcessRemains()).toBe(false);
      await running;
    });
    await probe;
    expect(ledger.noProcessRemains()).toBe(true);
  });

  it("accepts a launch that the operating system rejected", async () => {
    const ledger = createLocalProcessLedger();
    const child = ledger.observe(() => spawn("corpforge-missing-provider-command"));
    await once(child, "error");
    expect(ledger.noProcessRemains()).toBe(true);
  });

  it("does not accept a killed process, whose descendants are unknown", async () => {
    const ledger = createLocalProcessLedger();
    const child = ledger.observe(keepAlive);
    expect(ledger.noProcessRemains()).toBe(false);
    child.kill("SIGKILL");
    await once(child, "exit");
    expect(ledger.noProcessRemains()).toBe(false);
  });

  it("keeps the processes of concurrent executions apart", async () => {
    const first = createLocalProcessLedger(), second = createLocalProcessLedger();
    const child = first.observe(keepAlive);
    second.observe(() => undefined);
    expect(first.noProcessRemains()).toBe(false);
    expect(second.noProcessRemains()).toBe(true);
    child.kill("SIGKILL");
    await once(child, "exit");
  });

  it("includes a reused process and refuses one that it cannot identify", () => {
    const reused = createLocalProcessLedger(), unidentified = createLocalProcessLedger();
    const child = { pid: 1_999_999_996, exitCode: null as number | null };
    reused.observe(() => recordReusedLocalProcess(child));
    expect(reused.noProcessRemains()).toBe(false);
    child.exitCode = 0;
    expect(reused.noProcessRemains()).toBe(true);
    unidentified.observe(() => recordReusedLocalProcess(undefined));
    expect(unidentified.noProcessRemains()).toBe(false);
  });
});
