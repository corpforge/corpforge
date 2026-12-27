import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execute as antigravity } from "@corpforge/adapter-antigravity-local/server";
import { runChildProcess } from "@corpforge/adapter-utils/server-utils";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, issues } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import type { AdapterExecutionContext, AdapterExecutionResult } from "../adapters/index.js";
import { agentExecutionsHaveStopped } from "../services/agent-execution-stop.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../services/agent-lifecycle.js";
import { heartbeatService } from "../services/heartbeat.js";
import { PROCESS_IDENTITY_RECORDED } from "../services/native-local-process-stop.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping adapter entry cancellation tests: ${recoveryPostgresSupport.reason}`);

type Execute = (input: AdapterExecutionContext) => Promise<AdapterExecutionResult>;

describePostgres("pause after a run was cancelled between adapter entry and its PID", () => {
  const adapterType = "claude_local";
  const oldHome = process.env.CORPFORGE_HOME;
  const children = new Set<ChildProcess>();
  const childPids = new Set<number>();
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let work: ReturnType<typeof configureAgentLifecycle>;
  let home: string;
  let lifecycleEnabled = true;
  let entered: (runId: string) => void = () => undefined;
  let release: () => void = () => undefined;
  let finish: Execute;
  let backgroundCommand: string;

  function register(localProcessesObservable: boolean) {
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false, localProcessesObservable,
      execute: async input => {
        const released = new Promise<void>(resolve => { release = resolve; });
        entered(input.runId);
        await released;
        return finish(input);
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-adapter-entry-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-adapter-entry-"));
    process.env.CORPFORGE_HOME = home;
    backgroundCommand = path.join(home, "background-command.cjs");
    await writeFile(backgroundCommand, `
      const { spawn } = require("node:child_process");
      const { existsSync, writeFileSync } = require("node:fs");
      const [output, role] = process.argv.slice(2);
      if (role === "child") {
        setTimeout(() => undefined, 120000);
        writeFileSync(output, String(process.pid));
      } else {
        spawn(process.execPath, [__filename, output, "child"], { stdio: "ignore", detached: process.platform === "win32" }).unref();
        const poll = setInterval(() => { if (existsSync(output)) clearInterval(poll); }, 20);
      }`);
    heartbeat = heartbeatService(db);
    work = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost }, () => lifecycleEnabled);
  }, 90_000);

  afterEach(async () => {
    release();
    for (const child of children) child.kill("SIGKILL");
    for (const pid of childPids) { try { process.kill(pid, "SIGKILL"); } catch { continue; } }
    children.clear();
    childPids.clear();
    await heartbeat.drainActiveRunExecutions();
  });

  afterAll(async () => {
    await work?.stop();
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.CORPFORGE_HOME; else process.env.CORPFORGE_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function hire() {
    const companyId = randomUUID(), agentId = randomUUID();
    const userId = `adapter-entry-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Adapter entry", issuePrefix: `E${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Entered agent", adapterType, status: "idle", lifecycleState: "ready",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    return { companyId, agentId, userId, issueNumber: 0 };
  }

  type Hired = Awaited<ReturnType<typeof hire>>;

  async function enterAdapter(hired: Hired, execute: Execute, observable = true) {
    register(observable);
    finish = execute;
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: hired.companyId, title: "Work to dispatch", status: "todo",
      assigneeAgentId: hired.agentId, responsibleUserId: hired.userId, issueNumber: ++hired.issueNumber });
    const reached = new Promise<string>(resolve => { entered = resolve; });
    await heartbeat.wakeup(hired.agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, contextSnapshot: { issueId } });
    return reached;
  }

  const readRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;
  const agentState = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.lifecycleState;

  async function cancelThenFinish(hired: Hired, execute: Execute, observable = true) {
    const runId = await enterAdapter(hired, execute, observable);
    await heartbeat.cancelRun(runId);
    const cancelled = await readRun(runId);
    expect(cancelled).toMatchObject({ status: "cancelled", processPid: null });
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(false);
    release();
    await heartbeat.drainActiveRunExecutions();
    return { cancelled, settled: await readRun(runId) };
  }

  async function requestPause(agentId: string) {
    lifecycleEnabled = false;
    try {
      await createAgentLifecycle(db).pauseAgent(agentId);
      await heartbeat.cancelActiveForAgent(agentId);
    } finally { lifecycleEnabled = true; }
  }

  async function reaches(agentId: string, state: string) {
    await vi.waitFor(async () => {
      await work.process(agentId);
      expect(await agentState(agentId)).toBe(state);
    }, { timeout: 15_000, interval: 250 });
  }

  const keepAlive = ["-e", "setTimeout(() => undefined, 120000)"];
  const failBeforeLaunch: Execute = async () => { throw new Error("command is not executable"); };
  const failAfterFinishedProbe: Execute = async () => {
    await promisify(execFile)(process.execPath, ["-e", ""]);
    throw new Error("the version probe rejected this command");
  };
  const failBecauseCommandIsMissing: Execute = async () => {
    await new Promise((_resolve, reject) => { spawn(path.join(home, "missing-provider")).once("error", reject); });
    throw new Error("unreachable");
  };
  const declareNoProviderWork: Execute = async () => ({ exitCode: 1, signal: null, timedOut: false,
    errorMessage: "engine unavailable", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
  const declareNoProviderWorkAfterProbe: Execute = async input => {
    await promisify(execFile)(process.execPath, ["-e", ""]);
    return declareNoProviderWork(input);
  };
  const failAfterTimedOutProbe: Execute = async () => {
    await promisify(execFile)(process.execPath, keepAlive, { timeout: 200 });
    throw new Error("unreachable");
  };
  const failAfterTimedOutOwnGroupProbe: Execute = async input => {
    const result = await runChildProcess(`${input.runId}-probe`, process.execPath, keepAlive, { cwd: home, env: {}, timeoutSec: 0.2,
      graceSec: 1, onLog: async () => undefined });
    expect(result.timedOut).toBe(true);
    throw new Error("the version probe timed out");
  };
  const probeInOwnGroup = (runId: string, args: string[]) => runChildProcess(`${runId}-probe`, process.execPath, args, {
    cwd: home, env: {}, timeoutSec: 0, graceSec: 1, onLog: async () => undefined });
  const failAfterOwnGroupProbe: Execute = async input => {
    await probeInOwnGroup(input.runId, ["-e", ""]);
    throw new Error("the version probe rejected this command");
  };
  const leaveBackgroundProcess: Execute = async input => {
    const output = path.join(home, `background-${randomUUID()}`);
    const { exitCode } = await probeInOwnGroup(input.runId, [backgroundCommand, output]);
    expect(exitCode).toBe(0);
    const survivorPid = Number(await readFile(output, "utf8"));
    childPids.add(survivorPid);
    expect(() => process.kill(survivorPid, 0)).not.toThrow();
    throw new Error("the probe left a background process");
  };
  const acknowledgeLate: Execute = async () => ({ exitCode: null, signal: null, timedOut: false, errorCode: "late_code",
    errorMessage: "late message", resultJson: { lateOutput: true,
      executionCancellation: { state: "acknowledged", acknowledgedAt: "2026-01-01T00:00:00.000Z", forced: false } } });
  const failWithLiveUnreportedProcess: Execute = async () => {
    children.add(spawn(process.execPath, keepAlive, { stdio: "ignore" }));
    throw new Error("failed after an unreported launch");
  };
  const failWithUnsavedPid: Execute = async input => {
    await new Promise<void>(resolve => {
      void runChildProcess(input.runId, process.execPath, keepAlive, { cwd: home, env: {}, timeoutSec: 0, graceSec: 1,
        onLog: async () => undefined, onLogError: () => resolve(),
        onSpawn: async meta => {
          childPids.add(meta.pid);
          await input.onSpawn!({ ...meta, pid: 2 ** 40 });
        } }).catch(() => undefined);
    });
    throw new Error("failed after an unsaved launch");
  };
  const exitWithUnsavedPid: Execute = async input => {
    await runChildProcess(input.runId, process.execPath, ["-e", ""], { cwd: home, env: {}, timeoutSec: 0, graceSec: 1,
      onLog: async () => undefined, onLogError: () => undefined,
      onSpawn: async meta => { await input.onSpawn!({ ...meta, pid: 2 ** 40 }); } });
    throw new Error("failed after an unsaved launch");
  };

  it.each([
    ["the adapter fails before it launches a process", failBeforeLaunch, true],
    ["the operating system rejects the launch", failBecauseCommandIsMissing, true],
    ["the adapter declares that no provider work started", declareNoProviderWork, false],
    ["the adapter acknowledges the stop late", acknowledgeLate, false],
  ] as const)("finishes the pause and resumes when %s", async (_label, execute, observable) => {
    const hired = await hire();
    const { settled } = await cancelThenFinish(hired, execute, observable);
    expect(settled).toMatchObject({ status: "cancelled", executionStage: "settled", processPid: null });

    await requestPause(hired.agentId);
    await reaches(hired.agentId, "paused");
    await createAgentLifecycle(db).resumeAgent(hired.agentId);
    await reaches(hired.agentId, "ready");
  }, 60_000);

  const launchAfterReturn = (launch: (input: AdapterExecutionContext) => Promise<void>) => {
    let start!: () => void;
    let launched!: Promise<void>;
    const execute: Execute = async input => {
      launched = new Promise<void>(resolve => { start = resolve; }).then(() => launch(input));
      throw new Error("failed before a delayed launch");
    };
    return { execute, launch: async () => { start(); await launched; } };
  };
  const launchUnreported = async () => { children.add(spawn(process.execPath, keepAlive, { stdio: "ignore" })); };

  it.each([
    ["without onSpawn", launchUnreported],
    ["whose PID was not saved", async (input: AdapterExecutionContext) => {
      await launchUnreported();
      await expect(input.onSpawn!({ pid: 2 ** 40, processGroupId: null, startedAt: new Date().toISOString() })).rejects.toThrow();
    }],
    ["that only reports onSpawn", async (input: AdapterExecutionContext) => {
      await expect(input.onSpawn!({ pid: 2 ** 40, processGroupId: null, startedAt: new Date().toISOString() })).rejects.toThrow();
    }],
  ] as const)("retires the receipt after a late launch %s", async (_label, launch) => {
    const hired = await hire();
    const late = launchAfterReturn(launch);
    const { settled } = await cancelThenFinish(hired, late.execute);
    expect(settled.legacyProcessSettlement).not.toBeNull();
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(true);
    await late.launch();
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(false);
    await vi.waitFor(async () => expect((await readRun(settled.id)).legacyProcessSettlement).toBeNull());
    for (const child of children) child.kill("SIGKILL");
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(false);
  }, 60_000);

  it("follows the saved PID after a late launch", async () => {
    const hired = await hire();
    const late = launchAfterReturn(async input => {
      const child = spawn(process.execPath, keepAlive, { stdio: "ignore", detached: process.platform !== "win32" });
      children.add(child);
      await input.onSpawn!({ pid: child.pid!, processGroupId: process.platform === "win32" ? null : child.pid!,
        startedAt: new Date().toISOString() });
    });
    const { settled } = await cancelThenFinish(hired, late.execute);
    await late.launch();
    expect(await readRun(settled.id)).toMatchObject({ legacyProcessSettlement: null, processPid: [...children][0]!.pid });
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(false);
    for (const child of children) child.kill("SIGKILL");
    await requestPause(hired.agentId);
    await reaches(hired.agentId, "paused");
  }, 60_000);

  it("finishes a pause that itself cancels the entered run", async () => {
    const hired = await hire();
    await enterAdapter(hired, failBeforeLaunch);
    await requestPause(hired.agentId);
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(false);
    release();
    await heartbeat.drainActiveRunExecutions();
    await reaches(hired.agentId, "paused");
  }, 60_000);

  it("keeps only the late acknowledgement", async () => {
    const hired = await hire();
    const runId = await enterAdapter(hired, acknowledgeLate, false);
    await heartbeat.cancelRun(runId);
    const workspaceRecovery = {
      workspaceRestoreFailure: "restore_failed",
      workspaceRestoreRecovery: { schema: "corpforge.workspace-restore-recovery.v1", leaseIds: ["lease-1"] },
    };
    const before = await readRun(runId);
    await db.update(heartbeatRuns).set({ resultJson: { ...before.resultJson, ...workspaceRecovery } })
      .where(eq(heartbeatRuns.id, runId));
    const cancelled = await readRun(runId);
    const eventsBefore = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    release();
    await heartbeat.drainActiveRunExecutions();
    const settled = await readRun(runId);
    const eventsAfter = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(settled).toMatchObject({ status: "cancelled", error: cancelled.error, errorCode: cancelled.errorCode,
      finishedAt: cancelled.finishedAt, exitCode: cancelled.exitCode });
    expect(settled.resultJson).toEqual({ ...cancelled.resultJson, executionCancellation: {
      state: "acknowledged", acknowledgedAt: "2026-01-01T00:00:00.000Z", forced: false } });
    expect(eventsAfter.filter(e => e.message === "run cancelled" || e.message === "run succeeded" || e.message === "run failed"))
      .toEqual(eventsBefore.filter(e => e.message === "run cancelled" || e.message === "run succeeded" || e.message === "run failed"));
  }, 60_000);

  it.each([
    ["an unproven adapter exception", failBeforeLaunch, false],
    ["a finished probe", failAfterFinishedProbe, true],
    ["a finished probe with its own process group", failAfterOwnGroupProbe, true],
    ["a timed-out probe", failAfterTimedOutProbe, true],
    ["a timed-out probe with its own process group", failAfterTimedOutOwnGroupProbe, true],
    ["a finished probe that left a live child", leaveBackgroundProcess, true],
    ["a finished probe before the adapter declares that no provider work started", declareNoProviderWorkAfterProbe, false],
    ["a live process that the adapter did not report", failWithLiveUnreportedProcess, true],
    ["a live process whose PID was not saved", failWithUnsavedPid, true],
    ["a finished process whose PID was not saved", exitWithUnsavedPid, true],
  ] as const)("keeps waiting after %s", async (_label, execute, observable) => {
    const hired = await hire();
    const { settled } = await cancelThenFinish(hired, execute, observable);
    expect(settled).toMatchObject({ status: "cancelled", executionStage: "settled", processPid: null, legacyProcessSettlement: null });
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(false);
    await requestPause(hired.agentId);
    await work.process(hired.agentId);
    expect(await agentState(hired.agentId)).toBe("pausing");
  }, 60_000);

  it("does not use the acknowledgement of another run", async () => {
    const hired = await hire();
    await cancelThenFinish(hired, acknowledgeLate, false);
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(true);
    const { settled } = await cancelThenFinish(hired, failBeforeLaunch, false);
    expect(settled.resultJson?.executionCancellation).toBeUndefined();
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(false);
  }, 60_000);

  it.each([
    ["acknowledgement", acknowledgeLate],
    ["launch evidence", failBeforeLaunch],
  ] as const)("does not save the %s of a controller that lost the run", async (_label, execute) => {
    const hired = await hire();
    const runId = await enterAdapter(hired, execute);
    await heartbeat.cancelRun(runId);
    await db.update(heartbeatRuns).set({ controllerBootId: randomUUID(), controllerLeaseExpiresAt: null, executionStage: "settled" })
      .where(eq(heartbeatRuns.id, runId));
    release();
    await heartbeat.drainActiveRunExecutions();
    const run = await readRun(runId);
    expect(run.legacyProcessSettlement).toBeNull();
    expect(run.resultJson?.executionCancellation).toBeUndefined();
    expect(await agentExecutionsHaveStopped(db, [hired.agentId])).toBe(false);
  }, 60_000);

  async function enterAntigravity(signInCheck: "waits" | "passes") {
    const hired = await hire();
    const folder = await mkdtemp(path.join(home, "agy-"));
    const script = path.join(folder, "agy.cjs");
    const windows = process.platform === "win32";
    const command = path.join(folder, windows ? "agy.cmd" : "agy");
    await mkdir(path.join(folder, "home"));
    await writeFile(script, `
      const { writeFileSync } = require("node:fs");
      const signInCheck = process.argv.includes("login");
      if (!signInCheck || ${signInCheck === "waits"}) setTimeout(() => undefined, 120000);
      writeFileSync(require("node:path").join(__dirname, signInCheck ? "check" : "run"), "");`);
    await writeFile(command, windows ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
      { mode: 0o755 });
    const isolated = path.join(folder, "home");
    const runId = await enterAdapter(hired, input => antigravity({ ...input, config: { command, cwd: folder, graceSec: 1,
      corpforgeRuntimeSkills: [], env: { HOME: isolated, USERPROFILE: isolated } } }), false);
    release();
    const started = (phase: "check" | "run") => existsSync(path.join(folder, phase));
    await vi.waitFor(() => expect(started(signInCheck === "waits" ? "check" : "run")).toBe(true), { timeout: 20_000, interval: 50 });
    return { hired, runId, started };
  }

  it.each(["cancel", "pause"] as const)("does not start Antigravity after a %s during its sign-in check", async action => {
    const { hired, runId, started } = await enterAntigravity("waits");
    if (action === "cancel") await heartbeat.cancelRun(runId);
    else await requestPause(hired.agentId);
    await heartbeat.drainActiveRunExecutions();
    expect(await readRun(runId)).toMatchObject({ status: "cancelled", resultJson: { executionCancellation: { state: "acknowledged" } } });
    expect(started("run")).toBe(false);
    if (action === "cancel") await requestPause(hired.agentId);
    await reaches(hired.agentId, "paused");
    expect(started("run")).toBe(false);
  }, 60_000);

  it("keeps the PID of the Antigravity run and not the one of its sign-in check", async () => {
    const { hired, runId } = await enterAntigravity("passes");
    const identities = async () => (await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId)))
      .filter(event => event.eventType === PROCESS_IDENTITY_RECORDED).sort((a, b) => a.seq - b.seq)
      .map(event => event.payload?.processPid);
    await vi.waitFor(async () => expect(await identities()).toHaveLength(2), { timeout: 20_000, interval: 50 });
    const [checkPid, runPid] = await identities();
    expect(checkPid).not.toBe(runPid);
    expect(await readRun(runId)).toMatchObject({ status: "running", processPid: runPid });
    await heartbeat.cancelRun(runId);
    await heartbeat.drainActiveRunExecutions();
    expect(await readRun(runId)).toMatchObject({ status: "cancelled", resultJson: { executionCancellation: { state: "acknowledged" } } });
    await requestPause(hired.agentId);
    await reaches(hired.agentId, "paused");
  }, 60_000);
});
