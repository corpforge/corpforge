import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issues } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { agentExecutionsHaveStopped } from "../services/agent-execution-stop.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../services/agent-lifecycle.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const preparation = vi.hoisted(() => ({
  reached: null as null | ((runId: string) => void),
  release: null as null | (() => void),
}));
vi.mock("../services/heartbeat/run-preparation.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/heartbeat/run-preparation.js")>();
  return {
    ...actual,
    buildCorpforgeRuntimeMcpServers: async (input: Parameters<typeof actual.buildCorpforgeRuntimeMcpServers>[0]) => {
      const reached = preparation.reached;
      if (reached) {
        preparation.reached = null;
        await new Promise<void>(resolve => { preparation.release = resolve; reached(input.runId); });
      }
      return actual.buildCorpforgeRuntimeMcpServers(input);
    },
  };
});

const dispatching = vi.hoisted(() => ({
  reached: null as null | ((runId: string) => void),
  release: null as null | (() => void),
}));
vi.mock("../services/legacy-controller-lease.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/legacy-controller-lease.js")>();
  return {
    ...actual,
    watchLegacyControllerLease: (...args: Parameters<typeof actual.watchLegacyControllerLease>) => {
      const watch = actual.watchLegacyControllerLease(...args);
      return {
        ...watch,
        assertOwned: async (stage?: "dispatching") => {
          await watch.assertOwned(stage);
          const reached = dispatching.reached;
          if (stage !== "dispatching" || !reached) return;
          dispatching.reached = null;
          await new Promise<void>(resolve => { dispatching.release = resolve; reached(args[1].id); });
        },
      };
    },
  };
});

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping cancelled preparation tests: ${recoveryPostgresSupport.reason}`);

describePostgres("pause after a run was cancelled during preparation", () => {
  const adapterType = "claude_local";
  const dispatched = new Set<string>();
  const oldHome = process.env.CORPFORGE_HOME;
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let work: ReturnType<typeof configureAgentLifecycle>;
  let home: string;
  let lifecycleEnabled = true;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-cancelled-preparation-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-cancelled-preparation-"));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.add(input.runId);
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
    work = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost }, () => lifecycleEnabled);
  }, 90_000);

  afterEach(async () => {
    preparation.reached = null;
    preparation.release?.();
    preparation.release = null;
    dispatching.reached = null;
    dispatching.release?.();
    dispatching.release = null;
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

  async function startRun(point: typeof preparation, withTask: boolean) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `preparation-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Cancelled preparation", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Preparing agent", adapterType, status: "idle", lifecycleState: "ready",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    if (withTask) await db.insert(issues).values({ id: issueId, companyId, title: "Work to prepare", status: "todo", assigneeAgentId: agentId,
      responsibleUserId: userId, issueNumber: 1 });
    const reached = new Promise<string>(resolve => { point.reached = resolve; });
    await heartbeat.wakeup(agentId, !withTask ? { source: "on_demand", triggerDetail: "manual", reason: "manual" } : { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, contextSnapshot: { issueId } });
    const runId = await reached;
    return { companyId, agentId, userId, runId };
  }

  type Fixture = Awaited<ReturnType<typeof startRun>>;
  const agentState = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.lifecycleState;

  const readRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;

  async function reaches(agentId: string, state: string) {
    await vi.waitFor(async () => {
      await work.process(agentId);
      expect(await agentState(agentId)).toBe(state);
    }, { timeout: 15_000, interval: 250 });
  }

  async function pauseAgent(f: Fixture) {
    lifecycleEnabled = false;
    try {
      await createAgentLifecycle(db).pauseAgent(f.agentId);
      await heartbeat.cancelActiveForAgent(f.agentId);
    } finally { lifecycleEnabled = true; }
  }

  it.each([
    ["its task is reassigned", "issue_reassigned", "requested", (f: Fixture) => heartbeat.cancelRun(f.runId, "Cancelled before issue reassignment",
      { errorCode: "issue_reassigned", resultJson: { reassignmentStopConfirmed: true, issueMutationStopId: randomUUID() } })],
    ["its task is cancelled", "cancelled", undefined, (f: Fixture) => heartbeat.cancelRun(f.runId)],
    ["the run is cancelled", "cancelled", "requested", (f: Fixture) => heartbeat.cancelRun(f.runId, "Cancelled by a board operator",
      { resultJson: { cancelledByActorType: "user", cancelledByUserId: f.userId } })],
    ["the agent is paused", "agent_paused", undefined, pauseAgent],
  ] as const)("finishes the pause and resumes when %s", async (_label, errorCode, cancellationState, stop) => {
    const f = await startRun(preparation, true);
    await stop(f);
    expect(await agentExecutionsHaveStopped(db, [f.agentId])).toBe(false);
    preparation.release!();
    await heartbeat.drainActiveRunExecutions();

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run).toMatchObject({ status: "cancelled", errorCode, runtimeMode: "legacy", executionStage: "settled",
      processPid: null, controllerLeaseExpiresAt: null, resultJson: { executionRecovery: {
        kind: "bootstrap", providerWorkStarted: false, preparationSettledAt: expect.any(String) } } });
    expect((run!.resultJson?.executionCancellation as { state?: string } | undefined)?.state).toBe(cancellationState);
    expect(dispatched.has(f.runId)).toBe(false);

    if (errorCode !== "agent_paused") await pauseAgent(f);
    await vi.waitFor(async () => {
      await work.process(f.agentId);
      expect(await agentState(f.agentId)).toBe("paused");
    }, { timeout: 15_000, interval: 250 });

    await createAgentLifecycle(db).resumeAgent(f.agentId);
    await vi.waitFor(async () => {
      await work.process(f.agentId);
      expect(await agentState(f.agentId)).toBe("ready");
    }, { timeout: 15_000, interval: 250 });
  }, 60_000);

  it.each([
    ["without a task", false],
    ["with a task", true],
  ] as const)("finishes a pause between dispatching and adapter entry and resumes %s", async (_label, withTask) => {
    const f = await startRun(dispatching, withTask);
    expect(await readRun(f.runId)).toMatchObject({ status: "running", executionStage: "dispatching" });
    await pauseAgent(f);
    expect(await agentExecutionsHaveStopped(db, [f.agentId])).toBe(false);
    dispatching.release!();
    await heartbeat.drainActiveRunExecutions();

    expect(dispatched.has(f.runId)).toBe(false);
    expect(await readRun(f.runId)).toMatchObject({ status: "cancelled", executionStage: "settled", processPid: null,
      legacyProcessSettlement: null, resultJson: { executionRecovery: {
        kind: "bootstrap", providerWorkStarted: false, preparationSettledAt: expect.any(String) } } });
    await reaches(f.agentId, "paused");
    await createAgentLifecycle(db).resumeAgent(f.agentId);
    await reaches(f.agentId, "ready");
  }, 60_000);

  it.each([
    ["an unreleased lease", async (f: Fixture) => {
      await db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.runId, provider: "local", status: "retained" });
    }],
    ["an execution start event", async (f: Fixture) => {
      await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId: f.runId, seq: 100_000, eventType: "adapter.invoke" });
    }],
  ] as const)("keeps waiting without a task after %s", async (_label, retain) => {
    const f = await startRun(dispatching, false);
    await retain(f);
    await pauseAgent(f);
    dispatching.release!();
    await heartbeat.drainActiveRunExecutions();

    const run = await readRun(f.runId);
    expect(run).toMatchObject({ status: "cancelled", executionStage: "settled", processPid: null });
    expect(run.resultJson?.executionRecovery).toBeUndefined();
    expect(await agentExecutionsHaveStopped(db, [f.agentId])).toBe(false);
    await work.process(f.agentId);
    expect(await agentState(f.agentId)).toBe("pausing");
  }, 60_000);
});
