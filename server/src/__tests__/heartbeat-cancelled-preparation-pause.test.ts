import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@corpforge/db";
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

  async function startPreparing() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `preparation-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Cancelled preparation", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Preparing agent", adapterType, status: "idle", lifecycleState: "ready",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Work to prepare", status: "todo", assigneeAgentId: agentId,
      responsibleUserId: userId, issueNumber: 1 });
    const reached = new Promise<string>(resolve => { preparation.reached = resolve; });
    await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, contextSnapshot: { issueId } });
    const runId = await reached;
    return { agentId, userId, runId };
  }

  type Fixture = Awaited<ReturnType<typeof startPreparing>>;
  const agentState = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.lifecycleState;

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
    const f = await startPreparing();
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
});
