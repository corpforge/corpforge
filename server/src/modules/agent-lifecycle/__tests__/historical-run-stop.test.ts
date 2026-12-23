import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@corpforge/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../../__tests__/helpers/external-test-database.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../../../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../../../services/agent-lifecycle-driver.js";
import { agentExecutionsHaveStopped } from "../../../services/agent-execution-stop.js";
import { readProcessStartedAt } from "../../../services/hot-restart.js";
import { PROCESS_IDENTITY_RECORDED } from "../../../services/native-local-process-stop.js";
import { remoteTerminationReceipt } from "../../../services/remote-execution-termination.js";

const RECORDED_START = new Date("2026-01-01T00:00:00.000Z");
const FOREIGN_PID = 1_999_999_996;
const external = resolveExternalTestDatabaseUrl("CORPFORGE_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("historical run stop proof", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { database = await startEmbeddedPostgresTestDatabase("corpforge-historical-run-stop-"); db = createDb(database.connectionString); }
  }, 90_000);
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { if (external) await closeRegisteredClients(external); else await database?.cleanup(); });

  async function hire() {
    const id = randomUUID();
    const [company] = await db.insert(companies).values({ name: "Historical runs", issuePrefix: `H${id.slice(0, 7)}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Agent with history",
      adapterType: "claude_local", status: "idle", lifecycleState: "ready" }).returning();
    return agent;
  }

  async function addRun(agent: typeof agents.$inferSelect, patch: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: agent.companyId, agentId: agent.id,
      status: "succeeded", invocationSource: "on_demand", runtimeMode: "legacy", executionStage: "dispatching",
      startedAt: RECORDED_START, finishedAt: RECORDED_START,
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } }, ...patch }).returning();
    return run;
  }

  function neverDispatched(errorCode: string): Partial<typeof heartbeatRuns.$inferInsert> {
    const waiting = errorCode === "activity_hours_wait";
    return {
      status: "cancelled", errorCode, executionStage: "settled", controllerBootId: randomUUID(), sessionIdBefore: "earlier-session",
      runtimeModeResolvedAt: waiting ? null : RECORDED_START, runtimeModeReason: waiting ? null : "direct_adapter",
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, chatControlRecoveryAdmission: {} },
      resultJson: {
        cancellation: { source: waiting ? "control_plane" : "unknown", expected: waiting, initiator: { type: "system" },
          reason: "Held before dispatch", recordedAt: RECORDED_START.toISOString() },
        ...(waiting ? { executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false } } : {}),
      },
    };
  }

  function denySignalsTo(pid: number) {
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target === pid) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return kill(target, signal);
    });
  }

  async function pause(agentId: string) {
    const work = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost });
    try {
      await createAgentLifecycle(db).pauseAgent(agentId);
      await work.process(agentId);
      return (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.lifecycleState;
    } finally { await work.stop(); }
  }

  it("does not wait for a later process that reused a finished run's PID", async () => {
    const agent = await hire();
    await addRun(agent, { processPid: process.pid, processStartedAt: RECORDED_START });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
  }, 30_000);

  it.runIf(process.platform === "win32")("does not wait for a PID that denies access and does not exist", async () => {
    const agent = await hire();
    await addRun(agent, { processPid: FOREIGN_PID, processStartedAt: RECORDED_START });
    denySignalsTo(FOREIGN_PID);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
    expect(await pause(agent.id)).toBe("paused");
  }, 30_000);

  it.runIf(process.platform === "win32")("does not wait for a protected process that reused the PID", async () => {
    const agent = await hire();
    await addRun(agent, { processPid: 4, processStartedAt: RECORDED_START });
    expect(() => process.kill(4, 0)).toThrow(expect.objectContaining({ code: "EPERM" }));
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(true);
  }, 30_000);

  it("waits for the original process and tolerates sub-second start differences", async () => {
    const startedAt = new Date((await readProcessStartedAt(process.pid))!).getTime();
    for (const offset of [0, 400, -400]) {
      const agent = await hire();
      await addRun(agent, { processPid: process.pid, processStartedAt: new Date(startedAt + offset) });
      expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
    }
  }, 60_000);

  it("waits for a live PID without a recorded start time", async () => {
    const agent = await hire();
    await addRun(agent, { processPid: process.pid });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  it.each(["activity_hours_wait", "legacy_disposition_repair_suppressed"])("finishes a pause after a %s cancellation", async errorCode => {
    const agent = await hire();
    await addRun(agent, neverDispatched(errorCode));
    expect(await pause(agent.id)).toBe("paused");
  }, 30_000);

  it.each([
    { executionStage: "dispatching" },
    { errorCode: "cancelled" },
    { sessionIdAfter: "provider-session" },
    { processStartedAt: RECORDED_START },
    { resultJson: { executionCancellation: { state: "requested" } } },
    { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, remoteWorkspace: {} } },
  ])("waits when a suppressed repair has contradictory evidence: %j", async patch => {
    const agent = await hire();
    await addRun(agent, { ...neverDispatched("legacy_disposition_repair_suppressed"), ...patch });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  it.each(["adapter.invoke", PROCESS_IDENTITY_RECORDED])("waits when a suppressed repair recorded %s", async eventType => {
    const agent = await hire();
    const run = await addRun(agent, neverDispatched("legacy_disposition_repair_suppressed"));
    await db.insert(heartbeatRunEvents).values({ companyId: run.companyId, agentId: agent.id, runId: run.id, seq: 1, eventType });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  it("waits for an unreleased lease of a suppressed repair", async () => {
    const agent = await hire();
    const run = await addRun(agent, neverDispatched("legacy_disposition_repair_suppressed"));
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id, provider: "local", status: "active" });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  const cancelledPreparation = (state?: string): Partial<typeof heartbeatRuns.$inferInsert> => ({
    ...neverDispatched("cancelled"), runtimeModeResolvedAt: null, runtimeModeReason: null,
    resultJson: { ...(state ? { executionCancellation: { state } } : {}),
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false, preparationSettledAt: RECORDED_START.toISOString() } },
  });

  it.each(["cancelled", "issue_reassigned", "agent_paused", "a_future_code"].flatMap(errorCode =>
    [undefined, "requested"].map(state => [errorCode, state] as const)))(
    "finishes a pause after a settled preparation cancelled with %s and a %s stop", async (errorCode, state) => {
      const agent = await hire();
      await addRun(agent, { ...cancelledPreparation(state), errorCode });
      expect(await pause(agent.id)).toBe("paused");
    }, 30_000);

  it.each([
    { executionStage: "preparing" },
    { finishedAt: null },
    { processStartedAt: RECORDED_START },
    { sessionIdAfter: "provider-session" },
    { nativeSessionId: randomUUID() },
    { controllerLeaseExpiresAt: RECORDED_START },
    { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, remoteWorkspace: {} } },
    { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, nativeWorkspaceSync: {} } },
    { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, nativeExecutionInput: {} } },
    { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, nativeWorkspaceFinalizationOwner: {} } },
    { runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" }, sessionCheckpoint: {} } },
    { resultJson: { ...cancelledPreparation().resultJson, workspaceRestoreFailure: "restore_lock_timeout" } },
    { resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } },
    { resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false, preparationSettledAt: "unknown" } } },
    { resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: true, preparationSettledAt: RECORDED_START.toISOString() } } },
  ])("waits when a settled preparation has contradictory evidence: %j", async patch => {
    const agent = await hire();
    await addRun(agent, { ...cancelledPreparation("requested"), ...patch });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  it.each(["adapter.invoke", PROCESS_IDENTITY_RECORDED, "session.started"])("waits when a settled preparation recorded %s", async eventType => {
    const agent = await hire();
    const run = await addRun(agent, cancelledPreparation("requested"));
    await db.insert(heartbeatRunEvents).values({ companyId: run.companyId, agentId: agent.id, runId: run.id, seq: 1, eventType });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  it.each([
    { status: "active" },
    { status: "released", cleanupStatus: "failed", releasedAt: RECORDED_START },
    { status: "released", cleanupStatus: "success", releasedAt: RECORDED_START, metadata: { pendingCleanupInFlight: true } },
  ])("waits for the lease of a settled preparation: %j", async lease => {
    const agent = await hire();
    const run = await addRun(agent, cancelledPreparation("requested"));
    await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id, provider: "local", ...lease });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  it("waits for the native coordinator of a settled preparation", async () => {
    const agent = await hire();
    const run = await addRun(agent, cancelledPreparation("requested"));
    const [issue] = await db.insert(issues).values({ companyId: run.companyId, title: "Native ownership" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(nativeRunFinalizations).values({ companyId: run.companyId, runId: run.id, issueId: issue.id, phase: "observed" });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  it("waits for a requested stop without an acknowledgement", async () => {
    const agent = await hire();
    await addRun(agent, { status: "cancelled", errorCode: "issue_reassigned", executionStage: "settled",
      resultJson: { executionCancellation: { state: "requested" } } });
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);

  const recoveringWorkspace = (patch: Partial<typeof heartbeatRuns.$inferInsert> = {}): Partial<typeof heartbeatRuns.$inferInsert> => ({
    status: "cancelled", errorCode: "cancelled", executionStage: "settled", controllerBootId: randomUUID(), ...patch,
    resultJson: { workspaceRestoreFailure: "restore_unsafe_archive",
      workspaceRestoreRecovery: { schema: "corpforge.workspace-restore-recovery.v1", leaseIds: [] }, ...patch.resultJson },
  });

  it("waits for a conversation run with a pending workspace recovery and no stop proof", async () => {
    const agent = await hire();
    await addRun(agent, recoveringWorkspace());
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
    expect(await pause(agent.id)).toBe("pausing");
  }, 30_000);

  it("waits for a conversation-continuation run with a pending workspace recovery and no adapter dispatch", async () => {
    const agent = await hire();
    await addRun(agent, recoveringWorkspace({
      runnerProfileJson: {},
      resultJson: { conversationContinuation: "continue_conversation_v1" },
    }));
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
    expect(await pause(agent.id)).toBe("pausing");
  }, 30_000);

  it("finishes a pause when a pending workspace recovery has an acknowledged stop", async () => {
    const agent = await hire();
    await addRun(agent, recoveringWorkspace({ resultJson: { executionCancellation: { state: "acknowledged" } } }));
    expect(await pause(agent.id)).toBe("paused");
  }, 30_000);

  it("finishes a pause when a pending workspace recovery has a remote termination receipt", async () => {
    const agent = await hire();
    const run = await addRun(agent, recoveringWorkspace());
    const [lease] = await db.insert(environmentLeases).values({ companyId: run.companyId, heartbeatRunId: run.id, provider: "ssh",
      providerLeaseId: "synthetic-remote", status: "released", releasedAt: RECORDED_START, cleanupStatus: "success" }).returning();
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
    await db.update(environmentLeases).set({ metadata: { remoteExecutionTermination:
      remoteTerminationReceipt(lease, { providerLeaseId: lease.providerLeaseId, state: "stopped" }) } }).where(eq(environmentLeases.id, lease.id));
    expect(await pause(agent.id)).toBe("paused");
  }, 30_000);

  it.each([
    ["an unknown adapter", {}],
    ["a process adapter", { adapterDispatch: { adapterType: "process" } }],
  ])("finishes a pause after a settled run of %s", async (_label, runnerProfileJson) => {
    const agent = await hire();
    await addRun(agent, { ...recoveringWorkspace(), runnerProfileJson });
    await addRun(agent, { status: "cancelled", errorCode: "cancelled", executionStage: "settled", runnerProfileJson });
    expect(await pause(agent.id)).toBe("paused");
  }, 30_000);

  const savedStop = async (agent: typeof agents.$inferSelect, change: Record<string, unknown> = {}) => {
    const controllerBootId = randomUUID();
    const run = await addRun(agent, { status: "cancelled", errorCode: "cancelled", executionStage: "settled", controllerBootId });
    await db.update(heartbeatRuns).set({ legacyProcessSettlement: { schema: "corpforge.legacy-cancelled-execution-stop.v1",
      runId: run.id, companyId: run.companyId, agentId: run.agentId, runtimeMode: "legacy", targetKind: "local",
      controllerBootId, status: "cancelled", processRemaining: false, ...change } }).where(eq(heartbeatRuns.id, run.id));
    return run;
  };

  it("finishes a pause from a stop receipt saved before a restart", async () => {
    const agent = await hire();
    await savedStop(agent);
    expect(await pause(agent.id)).toBe("paused");
  }, 30_000);

  it.each([
    { runId: randomUUID() }, { controllerBootId: randomUUID() }, { agentId: randomUUID() }, { companyId: randomUUID() },
    { processRemaining: true }, { schema: "corpforge.legacy-process-settlement.v1" },
  ])("waits when a stop receipt does not match its run: %j", async change => {
    const agent = await hire();
    await savedStop(agent, change);
    expect(await agentExecutionsHaveStopped(db, [agent.id])).toBe(false);
  }, 30_000);
});
