import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, authUsers, budgetIncidents, budgetPolicies, companies, companyMemberships, costEvents, createDb, heartbeatRuns, issueComments, issueRelations, issues, issueTreeHolds } from "@corpforge/db";
import type { ActivityOutsideHoursMode, CompanyActivitySchedule } from "@corpforge/shared";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { errorHandler } from "../middleware/index.js";
import { issueTreeControlRoutes } from "../routes/issue-tree-control.js";
import { issueRoutes } from "../routes/issues.js";
import { buildOpenApiDocument } from "../routes/openapi.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../services/agent-lifecycle.js";
import { deliverBudgetResumeContinuations } from "../services/budget-resume-continuation.js";
import { budgetService, deliverBudgetEnforcement, flushBudgetEvaluationWork } from "../services/budgets.js";
import { CONVERSATION_CONTINUATION_POLICY } from "../services/conversation-continuation.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping activity hours start tests: ${recoveryPostgresSupport.reason}`);

const HOUR = 3_600_000;

describePostgres("start work that waits for the activity hours", () => {
  const adapterType = "codex_local";
  const dispatched: Array<{ runId: string; context: Record<string, unknown> }> = [];
  const oldHome = process.env.CORPFORGE_HOME;
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let lifecycle: ReturnType<typeof configureAgentLifecycle>;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-activity-start-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-activity-start-"));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.push({ runId: input.runId, context: { ...input.context } });
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
    lifecycle = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost });
  }, 120_000);

  afterAll(async () => {
    await lifecycle?.stop();
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.CORPFORGE_HOME; else process.env.CORPFORGE_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
  const readRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;
  const readRuns = (agentId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
  const readPayload = async (run: { wakeupRequestId: string | null }) => (await db.select().from(agentWakeupRequests)
    .where(eq(agentWakeupRequests.id, run.wakeupRequestId!)))[0]!.payload as Record<string, unknown>;
  const startsOf = (issueId: string) => dispatched.filter(entry => entry.context.issueId === issueId);

  async function seed(outsideHours: ActivityOutsideHoursMode = "defer_all") {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `start-user-${companyId}`;
    const activitySchedule: CompanyActivitySchedule = {
      enabled: true, timezone: "UTC", outsideHours, staggerMinutes: 0,
      windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: clock(Date.now() + 3 * HOUR), end: clock(Date.now() + 5 * HOUR) }],
    };
    await db.insert(authUsers).values({ id: userId, name: "Start user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Activity start fixture", issuePrefix: `S${companyId.slice(0, 6)}`, activitySchedule });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "admin" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Night agent", adapterType, status: "idle", lifecycleState: "ready", adapterConfig: {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Work for tonight", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    return { companyId, agentId, issueId, userId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function automatic(f: Fixture, extra: Record<string, unknown> = {}) {
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId, ...extra }, contextSnapshot: { issueId: f.issueId } });
    await heartbeat.drainActiveRunExecutions();
  }
  async function waiting(mode?: ActivityOutsideHoursMode) {
    const f = await seed(mode);
    await automatic(f);
    const wait = (await readRuns(f.agentId)).find(run => run.status === "scheduled_retry")!;
    expect(wait.contextSnapshot).toMatchObject({ wakeReason: "activity_hours_retry" });
    return { ...f, wait };
  }

  const board = (f: Fixture, role = "admin"): Express.Request["actor"] => ({
    type: "board", userId: f.userId, companyIds: [f.companyId], isInstanceAdmin: false, source: "session",
    memberships: [{ companyId: f.companyId, membershipRole: role, status: "active" }],
  }) as Express.Request["actor"];
  function app(actor: Express.Request["actor"]) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { req.actor = actor; next(); });
    server.use("/api", issueRoutes(db, {} as never));
    server.use("/api", issueTreeControlRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const press = (f: Fixture, body: Record<string, unknown> = {}, actor = board(f)) =>
    request(app(actor)).post(`/api/issues/${f.issueId}/activity-hours/start-now`).send(body);
  async function settle() {
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
  }
  async function finished(runId: string) {
    await vi.waitFor(async () => {
      await settle();
      expect((await readRun(runId)).status).toBe("succeeded");
    }, { timeout: 30_000, interval: 100 });
  }
  const readActivity = (f: Fixture) => db.select().from(activityLog).where(and(eq(activityLog.entityId, f.issueId),
    eq(activityLog.action, "issue.activity_hours_start_requested")));

  const reachLifecycle = (f: Fixture, state: string) => vi.waitFor(async () => {
    await lifecycle.process(f.agentId);
    expect((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]!.lifecycleState).toBe(state);
  }, { timeout: 30_000, interval: 100 });

  async function occupyAgent(f: Fixture) {
    const [busy] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      triggerDetail: "system", status: "running", startedAt: new Date(), lastOutputAt: new Date(), contextSnapshot: {} }).returning();
    return () => db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, busy!.id));
  }

  it.each(["defer_automatic", "defer_all"] as const)("starts the same run outside the hours once in %s", async mode => {
    const f = await waiting(mode);
    const detail = await request(app(board(f))).get(`/api/issues/${f.issueId}`);
    expect(detail.body.scheduledRetry).toMatchObject({ runId: f.wait.id, waitKind: "activity_hours", canStartNow: true });

    const res = await press(f, { runId: f.wait.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ outcome: "started", runId: f.wait.id });
    await finished(f.wait.id);
    expect(startsOf(f.issueId).map(entry => entry.runId)).toEqual([f.wait.id]);
    expect(await readPayload(f.wait)).toMatchObject({ activityHoursStart: { runId: f.wait.id, requestedByUserId: f.userId } });
    expect(await readActivity(f)).toMatchObject([{ actorType: "user", actorId: f.userId, runId: f.wait.id, agentId: f.agentId,
      details: { outcome: "started" } }]);

    const before = (await readRuns(f.agentId)).length;
    await heartbeat.promoteDueScheduledRetries(new Date(f.wait.scheduledRetryAt!.getTime() + HOUR));
    await settle();
    expect(startsOf(f.issueId)).toHaveLength(1);
    expect(await readRuns(f.agentId)).toHaveLength(before);
    expect((await press(f, { runId: f.wait.id })).body).toMatchObject({ outcome: "already_started" });
  }, 90_000);

  it("starts one run when two people press at the same time", async () => {
    const f = await waiting();
    const results = await Promise.all([press(f, { runId: f.wait.id }), press(f, { runId: f.wait.id })]);
    expect(results.map(res => res.body.outcome).sort()).toEqual(["already_started", "started"]);
    await finished(f.wait.id);
    expect(startsOf(f.issueId)).toHaveLength(1);
    expect(await readActivity(f)).toHaveLength(2);
  }, 90_000);

  it("hands every message that joined the wait to the agent", async () => {
    const f = await waiting();
    const ids: string[] = [];
    for (const body of ["First message", "Second message"]) {
      const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
        authorType: "user", authorUserId: f.userId, body }).returning();
      ids.push(comment!.id);
      await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
        requestedByActorType: "user", requestedByActorId: f.userId, payload: { issueId: f.issueId, commentId: comment!.id },
        contextSnapshot: { issueId: f.issueId, commentId: comment!.id, wakeReason: "issue_commented", source: "issue.comment" } });
      await heartbeat.drainActiveRunExecutions();
    }
    expect(startsOf(f.issueId)).toHaveLength(0);
    expect((await press(f)).body).toMatchObject({ outcome: "started", runId: f.wait.id });
    await finished(f.wait.id);
    expect(startsOf(f.issueId)).toHaveLength(1);
    expect(startsOf(f.issueId)[0]!.context.wakeCommentIds).toEqual(ids);
  }, 90_000);

  it("keeps Start now after the blockers of the waiting task are resolved", async () => {
    const f = await waiting();
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_blockers_resolved",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, wakeReason: "issue_blockers_resolved", source: "issue.blockers_resolved" } });
    await heartbeat.drainActiveRunExecutions();
    const detail = await request(app(board(f))).get(`/api/issues/${f.issueId}`);
    expect(detail.body.scheduledRetry).toMatchObject({ runId: f.wait.id, waitKind: "activity_hours", canStartNow: true });
    expect((await press(f)).body).toMatchObject({ outcome: "started", runId: f.wait.id });
    await finished(f.wait.id);
    expect(startsOf(f.issueId)).toHaveLength(1);
  }, 90_000);

  async function addBlocker(f: Fixture) {
    const [blocker] = await db.insert(issues).values({ companyId: f.companyId, title: "Blocker", status: "todo", issueNumber: 2 }).returning();
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blocker!.id, relatedIssueId: f.issueId, type: "blocks" });
    return () => db.update(issues).set({ status: "done" }).where(eq(issues.id, blocker!.id));
  }
  const obstacles: Record<string, { code: string; message: string; apply: (f: Fixture) => Promise<unknown> }> = {
    "a paused agent": { code: "agent_not_invokable", message: "the agent is paused",
      apply: f => db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId)) },
    "an agent without approval": { code: "agent_not_invokable", message: "the agent cannot work now",
      apply: f => db.update(agents).set({ status: "pending_approval" }).where(eq(agents.id, f.agentId)) },
    "a paused task": { code: "issue_paused", message: "the task is paused",
      apply: f => db.insert(issueTreeHolds).values({ companyId: f.companyId, rootIssueId: f.issueId, mode: "pause", status: "active",
        reason: "manual pause", releasePolicy: { strategy: "manual" } }) },
    "a reached budget": { code: "budget_blocked", message: "a budget limit stops this work", apply: async f => {
      await db.insert(budgetPolicies).values({ companyId: f.companyId, scopeType: "agent", scopeId: f.agentId, metric: "billed_cents",
        windowKind: "calendar_month_utc", amount: 1, hardStopEnabled: true, isActive: true });
      await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, provider: "test",
        biller: "test", billingType: "tokens", model: "test-model", costCents: 1, occurredAt: new Date() });
    } },
    "a daily limit": { code: "daily_cap", message: "the agent reached its daily limit",
      apply: f => db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 1, maxDailyRuns: 0 } } }).where(eq(agents.id, f.agentId)) },
    "an unfinished blocker": { code: "issue_dependencies_blocked", message: "the task waits for other tasks that block it", apply: addBlocker },
  };

  it.each(Object.keys(obstacles))("keeps the wait and says why when %s stops the work", async name => {
    const obstacle = obstacles[name]!;
    const f = await waiting();
    await obstacle.apply(f);
    const payload = await readPayload(f.wait);
    const res = await press(f);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ outcome: "blocked", runId: f.wait.id, scheduledRetryAt: f.wait.scheduledRetryAt!.toISOString(),
      message: expect.stringContaining(obstacle.message) });
    await settle();
    expect(await readRun(f.wait.id)).toEqual(f.wait);
    expect(await readPayload(f.wait)).toEqual(payload);
    expect(startsOf(f.issueId)).toHaveLength(0);
    expect(await readActivity(f)).toMatchObject([{ details: { outcome: "blocked", reason: obstacle.code } }]);
    const detail = await request(app(board(f))).get(`/api/issues/${f.issueId}`);
    expect(detail.body.scheduledRetry).toMatchObject({ startBlockedMessage: res.body.message, canStartNow: true });
  }, 90_000);

  async function expectSameWait(f: Fixture & { wait: typeof heartbeatRuns.$inferSelect }, runId = f.wait.id) {
    const run = await readRun(runId);
    expect(run).toMatchObject({ status: "scheduled_retry", scheduledRetryAt: f.wait.scheduledRetryAt, errorCode: null,
      scheduledRetryReason: "ai_connection_pool_wait", contextSnapshot: { wakeReason: "activity_hours_retry", retryReason: "ai_connection_pool_wait",
        scheduledRetryAt: f.wait.scheduledRetryAt!.toISOString() } });
    expect(run.resultJson ?? {}).not.toHaveProperty("executionWait");
    expect(await readPayload(run)).not.toHaveProperty("activityHoursStart");
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!.executionRunId).toBe(runId);
    expect(startsOf(f.issueId)).toHaveLength(0);
  }

  it.each(Object.keys(obstacles))("returns to the same wait when %s appears before the run is claimed", async name => {
    const f = await waiting();
    const release = await occupyAgent(f);
    expect((await press(f)).body).toMatchObject({ outcome: "started" });
    expect(await readRun(f.wait.id)).toMatchObject({ status: "queued" });
    await obstacles[name]!.apply(f);
    await release();
    await settle();
    await expectSameWait(f);
    expect((await readActivity(f)).map(row => [row.actorId, row.details?.outcome]).sort()).toEqual([[f.userId, "blocked"], [f.userId, "started"]]);
    await db.update(activityLog).set({ createdAt: new Date(Date.now() + 60_000) }).where(and(eq(activityLog.runId, f.wait.id),
      sql`${activityLog.details} ->> 'outcome' = 'started'`));
    const detail = await request(app(board(f))).get(`/api/issues/${f.issueId}`);
    expect(detail.body.scheduledRetry).toMatchObject({ runId: f.wait.id, canStartNow: true,
      startBlockedMessage: expect.stringContaining(obstacles[name]!.message) });
  }, 90_000);

  it("returns to the same wait when a person pauses the task through the API before the run is claimed", async () => {
    const f = await waiting();
    const release = await occupyAgent(f);
    expect((await press(f)).body).toMatchObject({ outcome: "started" });
    const held = await request(app(board(f))).post(`/api/issues/${f.issueId}/tree-holds`).send({ mode: "pause", reason: "manual pause" });
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    await release();
    await settle();
    await expectSameWait(f);
    expect((await readActivity(f)).map(row => row.details?.reason ?? row.details?.outcome).sort()).toEqual(["issue_paused", "started"]);
  }, 90_000);

  it("still starts outside the hours when the agent is in error or its manager is paused", async () => {
    for (const change of [
      (f: Fixture) => db.update(agents).set({ status: "error" }).where(eq(agents.id, f.agentId)),
      async (f: Fixture) => {
        const [manager] = await db.insert(agents).values({ companyId: f.companyId, name: "Manager", adapterType, status: "paused",
          lifecycleState: "ready", adapterConfig: {}, runtimeConfig: {} }).returning();
        await db.update(agents).set({ reportsTo: manager!.id }).where(eq(agents.id, f.agentId));
      },
    ]) {
      const f = await waiting();
      const release = await occupyAgent(f);
      await press(f);
      await change(f);
      await release();
      await finished(f.wait.id);
      expect(startsOf(f.issueId).map(entry => entry.runId)).toEqual([f.wait.id]);
    }
  }, 120_000);

  it("follows the hours again in the work that continues after a real budget stop", async () => {
    const f = await waiting();
    const release = await occupyAgent(f);
    expect((await press(f)).body).toMatchObject({ outcome: "started" });
    await release();
    const budgets = budgetService(db, { cancelWorkForScope: heartbeat.cancelBudgetScopeWork });
    await budgets.upsertPolicy(f.companyId, { scopeType: "agent", scopeId: f.agentId, metric: "billed_cents",
      windowKind: "calendar_month_utc", amount: 1, hardStopEnabled: true, isActive: true }, f.userId);
    const [event] = await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, provider: "test",
      biller: "test", billingType: "tokens", model: "test-model", costCents: 1, occurredAt: new Date() }).returning();
    await budgets.evaluateCostEvent(event!);
    await flushBudgetEvaluationWork(db, { companyId: f.companyId });
    await deliverBudgetEnforcement(db, { cancelWorkForScope: heartbeat.cancelBudgetScopeWork }, f.companyId);
    await settle();
    expect((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]).toMatchObject({ pauseReason: "budget" });
    expect(await readRun(f.wait.id)).toMatchObject({ status: "cancelled" });
    await reachLifecycle(f, "paused");
    const [incident] = await db.select().from(budgetIncidents).where(and(eq(budgetIncidents.companyId, f.companyId), eq(budgetIncidents.thresholdType, "hard")));
    await budgets.resolveIncident(f.companyId, incident!.id, { action: "raise_budget_and_resume", amount: 500 }, f.userId, "session");
    await reachLifecycle(f, "ready");
    await deliverBudgetResumeContinuations(db, { resumeTaskRetry: (companyId, requestId) => heartbeat.resumeTaskRetry(companyId, requestId) });
    expect((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]).toMatchObject({ pauseReason: null });
    await settle();
    await heartbeat.promoteDueScheduledRetries(new Date());
    await settle();
    expect(startsOf(f.issueId)).toHaveLength(0);
    const continued = (await readRuns(f.agentId)).filter(run => run.createdAt > f.wait.createdAt && run.wakeupRequestId);
    expect(continued.map(run => [run.status, run.errorCode, run.contextSnapshot?.wakeReason]).sort()).toEqual([
      ["cancelled", "activity_hours_wait", "task_retry"], ["scheduled_retry", null, "activity_hours_retry"]]);
    for (const run of continued) expect(await readPayload(run)).not.toHaveProperty("activityHoursStart");
  }, 90_000);

  const unusable: Record<string, (f: Fixture) => Promise<unknown>> = {
    "a terminated agent": f => db.update(agents).set({ status: "terminated" }).where(eq(agents.id, f.agentId)),
    "an agent with a terminated manager": async f => {
      const [manager] = await db.insert(agents).values({ companyId: f.companyId, name: "Manager", adapterType, status: "terminated",
        lifecycleState: "ready", adapterConfig: {}, runtimeConfig: {} }).returning();
      await db.update(agents).set({ reportsTo: manager!.id }).where(eq(agents.id, f.agentId));
    },
  };
  async function expectCancelled(f: Fixture, runId: string) {
    await settle();
    expect(await readRun(runId)).toMatchObject({ status: "cancelled" });
    expect((await readRuns(f.agentId)).filter(run => run.status === "scheduled_retry")).toEqual([]);
    expect(startsOf(f.issueId)).toHaveLength(0);
  }

  it.each(Object.keys(unusable))("cancels a queued start of %s", async name => {
    const f = await waiting();
    const release = await occupyAgent(f);
    await press(f);
    await unusable[name]!(f);
    expect(await heartbeat.returnActivityHoursStartToWait(f.wait.id)).toBe(false);
    expect(await readRun(f.wait.id)).toMatchObject({ status: "queued" });
    await release();
    await expectCancelled(f, f.wait.id);
  }, 90_000);

  it.each(Object.keys(unusable))("cancels the start of %s while the previous run closes", async name => {
    const f = await closing();
    expect((await press(f)).body).toMatchObject({ outcome: "waiting_for_cleanup" });
    await unusable[name]!(f);
    await f.close();
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 31_000));
    await expectCancelled(f, f.wait.id);
  }, 90_000);

  it.each(Object.keys(unusable))("cancels the start of %s that waits for a busy workspace", async name => {
    const f = await waiting();
    const release = await occupyAgent(f);
    await press(f);
    const retry = await busySuccessor(f, "workspace_busy");
    await unusable[name]!(f);
    await release();
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 1_000));
    await expectCancelled(f, retry.id);
  }, 90_000);

  async function closing() {
    const f = await waiting();
    await db.update(heartbeatRuns).set({ resultJson: { conversationContinuation: CONVERSATION_CONTINUATION_POLICY } }).where(eq(heartbeatRuns.id, f.wait.id));
    const [previous] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      triggerDetail: "system", status: "interrupted", runtimeMode: "legacy", finishedAt: new Date(), contextSnapshot: { issueId: f.issueId },
      processPid: process.pid, runnerProfileJson: { adapterDispatch: { adapterType } } }).returning();
    const close = () => db.update(heartbeatRuns).set({ processPid: null }).where(eq(heartbeatRuns.id, previous!.id));
    return { ...f, close };
  }

  it("waits for the previous run to close and then starts outside the hours", async () => {
    const f = await closing();
    expect((await press(f)).body).toMatchObject({ outcome: "waiting_for_cleanup", runId: f.wait.id });
    const detail = await request(app(board(f))).get(`/api/issues/${f.issueId}`);
    expect(detail.body.scheduledRetry).toMatchObject({ waitKind: "activity_hours", canStartNow: false, startsAfterCleanup: true });
    await f.close();
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 31_000));
    await finished(f.wait.id);
    expect(startsOf(f.issueId)).toHaveLength(1);
  }, 90_000);

  it.each(Object.keys(obstacles))("returns to the same wait when %s appears while the previous run closes", async name => {
    const f = await closing();
    expect((await press(f)).body).toMatchObject({ outcome: "waiting_for_cleanup" });
    await obstacles[name]!.apply(f);
    await f.close();
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 31_000));
    await settle();
    await expectSameWait(f);
    const detail = await request(app(board(f))).get(`/api/issues/${f.issueId}`);
    expect(detail.body.scheduledRetry).toMatchObject({ runId: f.wait.id, canStartNow: true,
      startBlockedMessage: expect.stringContaining(obstacles[name]!.message) });
    expect(detail.body.scheduledRetry).not.toHaveProperty("startsAfterCleanup", true);
  }, 90_000);

  async function busySuccessor(f: Fixture & { wait: typeof heartbeatRuns.$inferSelect }, retryReason: string) {
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(), errorCode: retryReason,
      resultJson: { executionRecovery: { kind: retryReason === "workspace_busy" ? "workspace_wait" : "ai_connection_wait", providerWorkStarted: false } },
    }).where(eq(heartbeatRuns.id, f.wait.id));
    expect(await heartbeat.scheduleBoundedRetry(f.wait.id, { retryReason, wakeReason: `${retryReason}_retry`, maxAttempts: 99, delayMs: 0 }))
      .toMatchObject({ outcome: "scheduled" });
    return (await readRuns(f.agentId)).find(run => run.retryOfRunId === f.wait.id)!;
  }

  it.each(["workspace_busy", "ai_connection_busy"].flatMap(reason => Object.keys(obstacles).map(name => [reason, name] as const)))(
    "returns a %s start to the activity hours wait when it meets %s", async (retryReason, name) => {
      const f = await waiting();
      const release = await occupyAgent(f);
      await press(f);
      const retry = await busySuccessor(f, retryReason);
      await obstacles[name]!.apply(f);
      await release();
      await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 1_000));
      await settle();
      await expectSameWait(f, retry.id);
      const detail = await request(app(board(f))).get(`/api/issues/${f.issueId}`);
      expect(detail.body.scheduledRetry).toMatchObject({ runId: retry.id, waitKind: "activity_hours", canStartNow: true,
        startBlockedMessage: expect.stringContaining(obstacles[name]!.message) });
    }, 90_000);

  it("lets the ordinary controls decide once the original time has passed", async () => {
    const f = await waiting();
    const release = await occupyAgent(f);
    await press(f);
    await db.update(agentWakeupRequests).set({ payload: sql`jsonb_set(${agentWakeupRequests.payload}, '{activityHoursStart,waitUntil}',
      ${JSON.stringify(new Date(Date.now() - 60_000).toISOString())}::jsonb)` }).where(eq(agentWakeupRequests.id, f.wait.wakeupRequestId!));
    await release();
    await settle();
    expect(startsOf(f.issueId)).toHaveLength(0);
    expect(await readRun(f.wait.id)).toMatchObject({ status: "cancelled", errorCode: "activity_hours_wait" });
    expect((await readRuns(f.agentId)).filter(run => run.status === "scheduled_retry")).toMatchObject([{ retryOfRunId: f.wait.id }]);
  }, 90_000);

  it("says the work already started when the start itself used the daily limit", async () => {
    const f = await waiting();
    const target = (await heartbeat.findActivityHoursWait({ companyId: f.companyId, issueId: f.issueId }))!;
    await occupyAgent(f);
    await press(f);
    await obstacles["a daily limit"]!.apply(f);
    expect(await heartbeat.startActivityHoursWait({ companyId: f.companyId, issueId: f.issueId, wait: target, userId: f.userId }))
      .toMatchObject({ outcome: "already_started", runId: f.wait.id });
  }, 90_000);

  it("starts after the blocker that returned it to the wait is done", async () => {
    const f = await waiting();
    const release = await occupyAgent(f);
    await press(f);
    const finishBlocker = await addBlocker(f);
    await release();
    await settle();
    await finishBlocker();
    expect((await press(f)).body).toMatchObject({ outcome: "started", runId: f.wait.id });
    await finished(f.wait.id);
    expect(startsOf(f.issueId)).toHaveLength(1);
  }, 90_000);

  it("waits for the usage limit first and then for the activity hours", async () => {
    const f = await waiting();
    const [limited] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "failed", startedAt: new Date(Date.now() - 18 * 60_000), finishedAt: new Date(Date.now() - 16 * 60_000),
      errorCode: "provider_session_open_rejected", resultJson: { providerFailure: { schema: "corpforge.provider-failure.v1", provider: "anthropic",
        phase: "startup", category: "rate_limit", httpStatus: 429, retryability: "unknown", message: "API error: 429 rate limit" } } }).returning();
    await press(f);
    await vi.waitFor(async () => {
      await settle();
      expect(await readRun(f.wait.id)).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    }, { timeout: 30_000, interval: 100 });
    const limitWait = (await readRuns(f.agentId)).find(run => run.retryOfRunId === f.wait.id)!;
    expect(limitWait).toMatchObject({ status: "scheduled_retry", contextSnapshot: { wakeReason: "provider_limit_retry" } });
    expect(await readPayload(limitWait)).not.toHaveProperty("activityHoursStart");
    expect((await press(f, { runId: limitWait.id })).body).toMatchObject({ outcome: "not_waiting" });
    expect(await readRun(limitWait.id)).toEqual(limitWait);

    await db.update(heartbeatRuns).set({ startedAt: new Date(Date.now() - 3 * HOUR), finishedAt: new Date(Date.now() - 2 * HOUR) })
      .where(eq(heartbeatRuns.id, limited!.id));
    await heartbeat.promoteDueScheduledRetries(new Date(limitWait.scheduledRetryAt!.getTime() + 1));
    await settle();
    expect(await readRun(limitWait.id)).toMatchObject({ status: "cancelled", errorCode: "activity_hours_wait" });
    expect(startsOf(f.issueId)).toHaveLength(0);
  }, 90_000);

  it.each([
    ["workspace_busy", true],
    ["ai_connection_busy", true],
    ["transient_failure", false],
    ["ai_connection_pool_wait", false],
  ] as const)("after a %s retry, starting outside the hours is %s", async (retryReason, starts) => {
    const f = await waiting();
    const release = await occupyAgent(f);
    await press(f);
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(),
      errorCode: retryReason === "workspace_busy" ? "workspace_busy" : "ai_connection_busy",
      resultJson: { executionRecovery: { kind: retryReason === "workspace_busy" ? "workspace_wait" : "ai_connection_wait", providerWorkStarted: false } } }).where(eq(heartbeatRuns.id, f.wait.id));
    const scheduled = await heartbeat.scheduleBoundedRetry(f.wait.id, { retryReason, wakeReason: `${retryReason}_retry`, maxAttempts: 99, delayMs: 0 });
    expect(scheduled).toMatchObject({ outcome: "scheduled" });
    const retry = (await readRuns(f.agentId)).find(run => run.retryOfRunId === f.wait.id)!;
    await release();
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 1_000));
    await settle();
    expect(startsOf(f.issueId).map(entry => entry.runId)).toEqual(starts ? [retry.id] : []);
    expect(await readRun(retry.id)).toMatchObject(starts ? { status: "succeeded" } : { status: "cancelled", errorCode: "activity_hours_wait" });
  }, 90_000);

  it("follows the hours again after the agent is paused and resumed before the start", async () => {
    const f = await waiting();
    const release = await occupyAgent(f);
    await press(f);
    await release();
    await createAgentLifecycle(db).pauseAgent(f.agentId);
    await heartbeat.cancelActiveForAgent(f.agentId);
    await reachLifecycle(f, "paused");
    await createAgentLifecycle(db).resumeAgent(f.agentId);
    await reachLifecycle(f, "ready");
    for (let pass = 0; pass < 3; pass += 1) {
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
      await heartbeat.promoteDueScheduledRetries(new Date());
      await settle();
    }
    expect(startsOf(f.issueId)).toHaveLength(0);
    const waits = (await readRuns(f.agentId)).filter(run => run.status === "scheduled_retry");
    expect(waits).toMatchObject([{ contextSnapshot: { wakeReason: "activity_hours_retry" } }]);
    expect(await readPayload(waits[0]!)).not.toHaveProperty("activityHoursStart");
    expect((await press(f)).body).toMatchObject({ outcome: "started", runId: waits[0]!.id });
    await finished(waits[0]!.id);
    expect(startsOf(f.issueId)).toHaveLength(1);
  }, 120_000);

  it("holds a task the started agent assigns", async () => {
    const f = await waiting("defer_automatic");
    await press(f);
    await finished(f.wait.id);
    const delegatedId = randomUUID();
    await db.insert(issues).values({ id: delegatedId, companyId: f.companyId, title: "Delegated", status: "todo", assigneeAgentId: f.agentId,
      responsibleUserId: f.userId, parentId: f.issueId, issueNumber: 3 });
    await heartbeat.wakeup(f.agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned", requestedByActorType: "agent",
      requestedByActorId: f.agentId, payload: { issueId: delegatedId }, contextSnapshot: { issueId: delegatedId } });
    await settle();
    expect(startsOf(delegatedId)).toHaveLength(0);
  }, 90_000);

  it("drops a start mark that arrives with a wake", async () => {
    const f = await seed();
    const mark = { runId: randomUUID(), requestedByUserId: f.userId, requestedAt: new Date().toISOString(), waitUntil: new Date().toISOString() };
    await automatic(f, { activityHoursStart: mark });
    expect(startsOf(f.issueId)).toHaveLength(0);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId));
    expect(wakes.length).toBeGreaterThan(0);
    for (const wake of wakes) expect(wake.payload).not.toHaveProperty("activityHoursStart");
    expect((await press(f, { activityHoursStart: mark })).status).toBe(400);
  }, 90_000);

  it("refuses an agent, another company and a person without permission", async () => {
    const f = await waiting();
    const other = await seed();
    const agent = { type: "agent", agentId: f.agentId, companyId: f.companyId, runId: randomUUID(), source: "agent_jwt" } as Express.Request["actor"];
    expect((await press(f, {}, agent)).status).toBe(403);
    expect((await press(f, {}, board(other))).status).toBe(404);
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(eq(companyMemberships.companyId, f.companyId));
    expect((await press(f, {}, board(f, "viewer"))).status).toBe(403);
    const detail = await request(app(board(f, "viewer"))).get(`/api/issues/${f.issueId}`);
    expect(detail.body.scheduledRetry).toMatchObject({ waitKind: "activity_hours", canStartNow: false });
    expect(await readRun(f.wait.id)).toEqual(f.wait);
    expect(await readActivity(f)).toHaveLength(0);
  }, 90_000);

  it("does nothing for a task that waits for something else", async () => {
    const f = await waiting();
    await db.update(heartbeatRuns).set({ scheduledRetryReason: "transient_failure", contextSnapshot: { issueId: f.issueId, wakeReason: "transient_failure_retry" } })
      .where(eq(heartbeatRuns.id, f.wait.id));
    const before = await readRun(f.wait.id);
    expect((await press(f)).body).toMatchObject({ outcome: "not_waiting", runId: null });
    expect(await readRun(f.wait.id)).toEqual(before);
    expect(await readActivity(f)).toMatchObject([{ actorType: "user", actorId: f.userId, runId: null, details: { outcome: "not_waiting" } }]);
    const detail = await request(app(board(f))).get(`/api/issues/${f.issueId}`);
    expect(detail.body.scheduledRetry).not.toHaveProperty("canStartNow");
  }, 90_000);

  it("leaves the wait alone when the task Retry or Retry now is used", async () => {
    const f = await waiting();
    const retry = await request(app(board(f))).post(`/api/issues/${f.issueId}/retry`).send({ idempotencyKey: randomUUID(), observedRunId: f.wait.id });
    expect(retry.body.scheduledRetry, JSON.stringify(retry.body)).toMatchObject({ outcome: "waiting",
      message: expect.stringContaining(f.wait.scheduledRetryAt!.toISOString()) });
    const retryNow = await request(app(board(f))).post(`/api/issues/${f.issueId}/scheduled-retry/retry-now`).send({});
    expect(retryNow.body).toMatchObject({ outcome: "waiting", scheduledRetry: { runId: f.wait.id, status: "scheduled_retry" } });
    expect(await readRun(f.wait.id)).toEqual(f.wait);
  }, 90_000);

  it("publishes the operation for board users only", () => {
    const operation = buildOpenApiDocument().paths["/api/issues/{id}/activity-hours/start-now"].post;
    expect(operation["x-corpforge-authorization"]).toMatchObject({ actor: "board" });
  });
});
