import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issueRelations, issues } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping paused assignee new task tests: ${recoveryPostgresSupport.reason}`);

describePostgres("new task for a manually paused assignee", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatched: string[] = [];
  const pauseDuringFailure = new Map<string, string[]>();
  const oldHome = process.env.CORPFORGE_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-paused-assignee-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-paused-assignee-"));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.push(input.runId);
        const holds = pauseDuringFailure.get(input.agent.id);
        if (holds) {
          await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, String(input.context.issueId)));
          await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: holds,
            pauseReason: holds[0], pausedAt: new Date() }).where(eq(agents.id, input.agent.id));
          return { exitCode: 1, signal: null, timedOut: false, errorMessage: "Provider startup failed",
            executionRecovery: { kind: "bootstrap" as const, providerWorkStarted: false } };
        }
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 240_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.CORPFORGE_HOME; else process.env.CORPFORGE_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seed(holds: string[]) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `paused-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Paused assignee fixture", issuePrefix: `P${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Morgan", adapterType, adapterConfig: {},
      status: "paused", lifecycleState: "paused", lifecycleHolds: holds, pauseReason: holds[0] ?? null, pausedAt: new Date() });
    await db.insert(issues).values({ id: issueId, companyId, title: "Task created while Morgan is paused", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    return { companyId, agentId, issueId };
  }

  const runs = (f: { companyId: string; agentId: string }) => db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, f.agentId)));

  it("keeps the task waiting while the pause lasts and starts it once on resume", async () => {
    const f = await seed(["manual"]);
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    const [waiting] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(waiting.status).toBe("todo");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(0);
    expect(await runs(f)).toHaveLength(0);

    await db.update(agents).set({ status: "idle", lifecycleState: "ready", lifecycleHolds: [], pauseReason: null, pausedAt: null })
      .where(eq(agents.id, f.agentId));
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.drainActiveRunExecutions();
    const ids = new Set((await runs(f)).map(run => run.id));
    expect(dispatched.filter(id => ids.has(id))).toHaveLength(1);
    const [finished] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(finished.status).toBe("done");
  }, 180_000);

  const finishResume = (agentId: string) => db.update(agents)
    .set({ status: "idle", lifecycleState: "ready", lifecycleHolds: [], pauseReason: null, pausedAt: null })
    .where(eq(agents.id, agentId));

  async function expectWaiting(f: { issueId: string }, status: string) {
    const [waiting] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(waiting.status).toBe(status);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(0);
  }

  async function expectStartedOnce(f: { companyId: string; agentId: string; issueId: string }) {
    await heartbeat.drainActiveRunExecutions();
    const ids = new Set((await runs(f)).map(run => run.id));
    expect(dispatched.filter(id => ids.has(id))).toHaveLength(1);
    const [finished] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(finished.status).toBe("done");
  }

  it("keeps a new task waiting when the person resumes the agent before the pause has finished", async () => {
    const f = await seed([]);
    await finishResume(f.agentId);
    const lifecycle = createAgentLifecycle(db);
    await lifecycle.pauseAgent(f.agentId);
    await lifecycle.resumeAgent(f.agentId);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent).toMatchObject({ status: "paused", lifecycleState: "pausing", lifecycleHolds: [] });

    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await expectWaiting(f, "todo");
    expect(await runs(f)).toHaveLength(0);

    await finishResume(f.agentId);
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await expectStartedOnce(f);
  }, 180_000);

  it.each(["todo", "in_progress"] as const)("keeps a %s task with an earlier failed run waiting for its manually paused assignee", async status => {
    const f = await seed(["manual"]);
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "failed",
      errorCode: "process_lost", error: "Process lost", contextSnapshot: { issueId: f.issueId },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 30_000) });

    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await expectWaiting(f, status);
    expect(await runs(f)).toHaveLength(1);

    await finishResume(f.agentId);
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await expectWaiting(f, status);
    expect((await runs(f)).map(run => run.status).sort()).toEqual(["failed", "scheduled_retry"]);
  }, 180_000);

  it.each([
    ["manual", "in_progress"],
    ["budget", "blocked"],
  ])("releases a run that failed as a %s hold paused its agent and leaves the task %s", async (hold, status) => {
    const f = await seed([]);
    await finishResume(f.agentId);
    pauseDuringFailure.set(f.agentId, [hold]);
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.drainActiveRunExecutions();
    expect((await runs(f)).map(run => run.status)).toEqual(["failed"]);
    const [released] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(released).toMatchObject({ status, executionRunId: null });
    if (hold !== "manual") return;

    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(await runs(f)).toHaveLength(1);
    pauseDuringFailure.delete(f.agentId);
    await finishResume(f.agentId);
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect((await runs(f)).map(run => run.status).sort()).toEqual(["failed", "scheduled_retry"]);
  }, 180_000);

  it("holds a resolved dependency wake during the pause without counting a failure and delivers it on resume", async () => {
    const f = await seed(["manual"]);
    const blockerId = randomUUID();
    await db.update(issues).set({ status: "blocked", blockedTransitionAt: new Date(Date.now() - 60_000) }).where(eq(issues.id, f.issueId));
    await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Finished blocker", status: "done", issueNumber: 2 });
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks" });

    const paused = await heartbeat.reconcileResolvedDependencyWakes({ companyId: f.companyId, issueId: f.issueId });
    expect(paused).toMatchObject({ healed: 0, enqueueFailed: 0, deferredOrFailed: 1 });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toHaveLength(0);
    await expectWaiting(f, "blocked");

    await finishResume(f.agentId);
    const resumed = await heartbeat.reconcileResolvedDependencyWakes({ companyId: f.companyId, issueId: f.issueId });
    expect(resumed.healed).toBe(1);
    await expectStartedOnce(f);
  }, 180_000);

  it.each([
    ["an automatic environment change", []],
    ["a budget hold that was removed", ["budget"]],
  ])("still escalates a new task while the assignee is pausing with no holds because of %s", async (_cause, causeHolds) => {
    const f = await seed([]);
    await db.update(agents).set({ lifecycleState: "pausing", lifecycleOperation: {
      id: randomUUID(), hostComplete: false, completedPluginIds: [], attempts: 0,
      pauseCause: { holds: causeHolds, companyPauseReason: null },
    } }).where(eq(agents.id, f.agentId));
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    const [saved] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(saved.status).toBe("blocked");
    expect(await runs(f)).toHaveLength(0);
  }, 180_000);

  it("still escalates a new task whose assignee is paused by something other than a person", async () => {
    const f = await seed(["budget"]);
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    const [saved] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(saved.status).not.toBe("todo");
    expect(await runs(f)).toHaveLength(0);
  }, 180_000);
});
