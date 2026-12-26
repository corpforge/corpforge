import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, approvals, authUsers, budgetPolicies, companies, companyMemberships, costEvents, createDb, heartbeatRunEvents, heartbeatRuns, issueApprovals, issueComments, issueRecoveryActions, issues } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../services/agent-lifecycle.js";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { heartbeatService } from "../services/heartbeat.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy, parseIssueExecutionState } from "../services/issue-execution-policy.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping paused agent waiting work tests: ${recoveryPostgresSupport.reason}`);

type Reviewer = "none" | "other" | "assignee";
type RunValues = Partial<typeof heartbeatRuns.$inferInsert>;

describePostgres("work that waits while a person pauses its agent", () => {
  const adapterType = "codex_local";
  const started: Array<{ runId: string; issueId: string; agentId: string; status: string; stageId: string | null; context: Record<string, unknown> }> = [];
  const oldHome = process.env.CORPFORGE_HOME;
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let work: ReturnType<typeof configureAgentLifecycle>;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-paused-waiting-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-paused-waiting-"));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        const issue = await readIssue(String(input.context.issueId));
        const state = parseIssueExecutionState(issue.executionState);
        started.push({ runId: input.runId, issueId: issue.id, agentId: input.agent.id, status: issue.status,
          stageId: state?.currentStageId ?? null, context: { ...input.context } });
        const verdict = state?.status === "pending" ? applyIssueExecutionPolicyTransition({ issue,
          policy: normalizeIssueExecutionPolicy(issue.executionPolicy), requestedStatus: "done", requestedAssigneePatch: {},
          actor: { agentId: input.agent.id }, commentBody: "Approved" }).patch : {};
        await db.update(issues).set({ status: "done", ...verdict }).where(eq(issues.id, issue.id));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
    work = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost });
  }, 240_000);

  afterAll(async () => {
    await work?.stop();
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.CORPFORGE_HOME; else process.env.CORPFORGE_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  const readIssue = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  const startsOf = (issueId: string) => started.filter(entry => entry.issueId === issueId);

  async function seed(status: string, reviewer: Reviewer = "none") {
    const companyId = randomUUID(), agentId = randomUUID(), otherId = randomUUID(), issueId = randomUUID(), stageId = randomUUID();
    const reviewerId = reviewer === "assignee" ? agentId : otherId;
    const userId = `waiting-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Paused waiting work", issuePrefix: `W${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    for (const [id, name] of [[agentId, "Morgan"], [otherId, "Riley"]] as const) {
      await db.insert(agents).values({ id, companyId, name, adapterType, adapterConfig: {}, status: "idle", lifecycleState: "ready" });
    }
    const participant = { type: "agent" as const, agentId: reviewerId, userId: null };
    await db.insert(issues).values({ id: issueId, companyId, title: "Waiting task", status, assigneeAgentId: agentId,
      responsibleUserId: userId, issueNumber: 1, ...(reviewer === "none" ? {} : {
        executionPolicy: { mode: "normal", commentRequired: true, stages: [{ id: stageId, type: "review", approvalsNeeded: 1,
          participants: [{ id: randomUUID(), ...participant }] }] },
        executionState: { status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
          currentParticipant: participant, returnAssignee: { type: "agent", agentId, userId: null },
          completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null },
      }) });
    return { companyId, agentId, otherId, reviewerId, issueId, stageId, userId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const readRuns = (f: Fixture, issueId = f.issueId) => db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.issueId, issueId)));

  async function insertRun(f: Fixture, values: RunValues, context: Record<string, unknown> = {}, issueId = f.issueId) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId, scopeKind: "issue",
      invocationSource: "automation", triggerDetail: "system", status: "scheduled_retry", runtimeMode: "legacy",
      responsibleUserId: f.userId, contextSnapshot: { issueId, taskId: issueId, ...context }, ...values }).returning();
    if (values.status === undefined || values.status === "queued") await db.update(issues).set({ executionRunId: run!.id }).where(eq(issues.id, issueId));
    return run!;
  }
  const insertWait = (f: Fixture, scheduledRetryReason: string, context: Record<string, unknown> = {}, values: RunValues = {}, issueId = f.issueId) =>
    insertRun(f, { scheduledRetryReason, scheduledRetryAttempt: 1, scheduledRetryAt: new Date(Date.now() + 3_600_000), ...values },
      { retryReason: scheduledRetryReason, ...context }, issueId);

  const lifecycleState = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.lifecycleState;
  async function reach(agentId: string, state: string) {
    await vi.waitFor(async () => {
      await work.process(agentId);
      expect(await lifecycleState(agentId)).toBe(state);
    }, { timeout: 30_000, interval: 100 });
  }
  async function pause(agentId: string, stop: "route" | "lifecycle" = "route") {
    await createAgentLifecycle(db).pauseAgent(agentId);
    if (stop === "route") await heartbeat.cancelActiveForAgent(agentId);
    await reach(agentId, "paused");
  }
  async function resume(agentId: string) {
    await createAgentLifecycle(db).resumeAgent(agentId);
    await reach(agentId, "ready");
  }
  async function sweep(f: Fixture, passes = 3) {
    for (let pass = 0; pass < passes; pass += 1) {
      await settleUnrecoverableExecutions(db);
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
      await heartbeat.promoteDueScheduledRetries(new Date());
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
    }
  }
  const readActions = (f: Fixture) => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, f.companyId));
  async function expectWaiting(f: Fixture, status: string, runCount: number, issueId = f.issueId) {
    expect((await readIssue(issueId)).status).toBe(status);
    expect(await readActions(f)).toHaveLength(0);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).toHaveLength(0);
    expect(await readRuns(f, issueId)).toHaveLength(runCount);
    expect(startsOf(issueId)).toHaveLength(0);
  }
  async function expectStartedOnce(f: Fixture, issueId = f.issueId) {
    expect(startsOf(issueId)).toHaveLength(1);
    expect((await readIssue(issueId)).status).toBe("done");
    expect(await readActions(f)).toHaveLength(0);
  }

  it.each([
    ["todo", "ai_connection_pool_wait"],
    ["in_progress", "ai_connection_pool_wait"],
    ["in_progress", "ai_connection_busy"],
    ["in_progress", "workspace_busy"],
    ["in_progress", "runner_revision_wait"],
    ["in_progress", "storage_unavailable_wait"],
    ["in_progress", "transient_failure"],
    ["in_progress", "provider_connection_wait"],
  ])("keeps a %s task that waits for %s and starts it once on resume", async (status, reason) => {
    const f = await seed(status);
    await insertWait(f, reason, { wakeReason: "issue_assigned" });
    await pause(f.agentId);
    await sweep(f);
    await expectWaiting(f, status, 1);
    await resume(f.agentId);
    await sweep(f);
    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]!.context.wakeReason).toBe("issue_assigned");
  }, 180_000);

  it("resumes the monitor check of a task in review that has no reviewer", async () => {
    const f = await seed("in_review");
    await insertWait(f, "ai_connection_pool_wait", { wakeReason: "issue_monitor_due", source: "issue.monitor", monitorNotes: "Check the CI result" });
    await pause(f.agentId);
    await sweep(f);
    await expectWaiting(f, "in_review", 1);
    await resume(f.agentId);
    await sweep(f);
    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]).toMatchObject({ agentId: f.agentId, status: "in_review",
      context: { wakeReason: "issue_monitor_due", source: "issue.monitor", monitorNotes: "Check the CI result" } });
  }, 180_000);

  it.each(["route", "lifecycle"] as const)("keeps every waiting and queued task of the agent when the %s stops them", async stop => {
    const f = await seed("in_progress");
    const second = randomUUID(), third = randomUUID();
    for (const [index, id] of [second, third].entries()) await db.insert(issues).values({ id, companyId: f.companyId, title: "Another waiting task",
      status: "in_progress", assigneeAgentId: f.agentId, responsibleUserId: f.userId, issueNumber: index + 2 });
    await insertWait(f, "ai_connection_pool_wait");
    await insertWait(f, "ai_connection_pool_wait", {}, {}, second);
    await insertRun(f, { status: "queued" }, { wakeReason: "issue_assigned" }, third);
    const ids = [f.issueId, second, third];
    await pause(f.agentId, stop);
    await sweep(f);
    for (const id of ids) await expectWaiting(f, "in_progress", 1, id);
    await resume(f.agentId);
    await sweep(f);
    for (const id of ids) await expectStartedOnce(f, id);
  }, 180_000);

  it("waits again on resume while the usage limit is still active", async () => {
    const f = await seed("in_progress");
    const resetAt = new Date(Date.now() + 44 * 60_000);
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "failed", startedAt: new Date(Date.now() - 18 * 60_000), finishedAt: new Date(Date.now() - 16 * 60_000),
      errorCode: "provider_session_open_rejected", resultJson: { providerFailure: { schema: "corpforge.provider-failure.v1", provider: "anthropic",
        phase: "startup", category: "rate_limit", httpStatus: 429, retryability: "unknown",
        message: "API error: 429 This request would exceed your account's rate limit. Please try again later" } } });
    await insertWait(f, "ai_connection_pool_wait", {}, { scheduledRetryAt: resetAt });
    await pause(f.agentId);
    await sweep(f);
    await resume(f.agentId);
    await sweep(f);
    expect(startsOf(f.issueId)).toHaveLength(0);
    expect(await readActions(f)).toHaveLength(0);
    expect((await readIssue(f.issueId)).status).toBe("in_progress");
    const waiting = (await readRuns(f)).filter(run => run.status === "scheduled_retry");
    expect(waiting).toMatchObject([{ scheduledRetryReason: "ai_connection_pool_wait" }]);
    expect(waiting[0]!.scheduledRetryAt!.getTime()).toBeGreaterThan(Date.now() + 40 * 60_000);
  }, 180_000);

  it("holds the waiting task on resume until its pending approval is decided", async () => {
    const f = await seed("in_progress");
    await insertWait(f, "provider_connection_wait");
    await pause(f.agentId);
    const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "request_board_approval", status: "pending", payload: {} }).returning();
    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.issueId, approvalId: approval!.id });
    await resume(f.agentId);
    await sweep(f);
    await expectWaiting(f, "in_progress", 1);
    await db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, approval!.id));
    await sweep(f);
    await expectStartedOnce(f);
  }, 180_000);

  it("keeps the wait across repeated pauses without spending a failure", async () => {
    const f = await seed("in_progress");
    await insertWait(f, "transient_failure", { retryReason: "issue_continuation_needed" }, { scheduledRetryAttempt: 2 });
    for (let round = 0; round < 3; round += 1) {
      await pause(f.agentId);
      await sweep(f, 1);
      await resume(f.agentId);
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    }
    const waiting = (await readRuns(f)).filter(run => run.status === "scheduled_retry");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.contextSnapshot).toMatchObject({ executionRetryAccounting: { failureRetries: 2 } });
    await sweep(f);
    await expectStartedOnce(f);
  }, 180_000);

  it.each(["none", "assignee", "other"] as const)("still holds a run that started before the pause (reviewer: %s)", async reviewer => {
    const f = await seed(reviewer === "none" ? "in_progress" : "in_review", reviewer);
    const agentId = reviewer === "other" ? f.otherId : f.agentId;
    const run = await insertRun(f, { status: "cancelled", agentId, errorCode: "agent_paused", finishedAt: new Date(), nextEventSeq: 2 });
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId, runId: run.id, seq: 1, eventType: "adapter.invoke" });
    await sweep(f);
    expect((await readIssue(f.issueId)).status).toBe("blocked");
    expect(await readActions(f)).toMatchObject([{ cause: "legacy_execution_requires_reconciliation" }]);
    expect(startsOf(f.issueId)).toHaveLength(0);
  }, 180_000);

  it.each([
    ["other", "no run"], ["other", "a finished run"], ["other", "a failed run"], ["other", "a waiting run"],
    ["assignee", "no run"], ["assignee", "a finished run"], ["assignee", "a waiting run"],
  ] as const)("keeps the review stage while the reviewer (%s) with %s is paused and starts the review on resume", async (reviewer, history) => {
    const f = await seed("in_review", reviewer);
    const past = { startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 30_000), agentId: f.reviewerId };
    if (history === "a finished run") await insertRun(f, { status: "succeeded", ...past });
    if (history === "a failed run") await insertRun(f, { status: "failed", errorCode: "process_lost", ...past,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    if (history === "a waiting run") await insertWait(f, "ai_connection_pool_wait",
      { wakeReason: "execution_review_participant_recovery", retryReason: "execution_review_participant_recovery" }, { agentId: f.reviewerId });
    const before = (await readRuns(f)).length;
    await pause(f.reviewerId);
    await sweep(f);
    await expectWaiting(f, "in_review", before);
    expect((await readIssue(f.issueId)).executionState).toMatchObject({ status: "pending", currentStageId: f.stageId });
    await resume(f.reviewerId);
    await sweep(f, 1);
    if (history === "a failed run") await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date() })
      .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.status, "scheduled_retry")));
    await sweep(f);
    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]).toMatchObject({ agentId: f.reviewerId, status: "in_review", stageId: f.stageId });
    expect((await readIssue(f.issueId)).executionState).toMatchObject({ status: "completed", lastDecisionOutcome: "approved" });
  }, 180_000);

  it.each([
    ["is held by its budget", { status: "paused", lifecycleState: "paused", lifecycleHolds: ["budget"], pauseReason: "budget", pausedAt: new Date() }],
    ["is terminated", { status: "terminated", lifecycleState: "terminated" }],
  ] as const)("still escalates a review whose reviewer %s", async (_label, values) => {
    const f = await seed("in_review", "other");
    await db.update(agents).set({ ...values, lifecycleHolds: "lifecycleHolds" in values ? [...values.lifecycleHolds] : [] })
      .where(eq(agents.id, f.reviewerId));
    if (values.status === "paused") {
      await db.insert(budgetPolicies).values({ companyId: f.companyId, scopeType: "agent", scopeId: f.reviewerId,
        metric: "billed_cents", windowKind: "calendar_month_utc", amount: 1, hardStopEnabled: true, isActive: true });
      await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.reviewerId, issueId: f.issueId, provider: "test",
        biller: "test", billingType: "tokens", model: "test-model", costCents: 1, occurredAt: new Date() });
    }
    await sweep(f);
    expect((await readIssue(f.issueId)).status).toBe("blocked");
    expect(await readActions(f)).toMatchObject([{ status: "active", cause: "execution_review_participant_recovery" }]);
    expect(startsOf(f.issueId)).toHaveLength(0);
  }, 180_000);
});
