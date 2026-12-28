import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentTaskSessions, agentWakeupRequests, approvals, authUsers, budgetPolicies, companies, companyMemberships, costEvents, createDb, heartbeatRunEvents, heartbeatRuns, issueApprovals, issueComments, issueExecutionDecisions, issueRecoveryActions, issueRelations, issues, issueThreadInteractions } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../services/agent-lifecycle.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { heartbeatService } from "../services/heartbeat.js";
import { legacyControllerBootId } from "../services/legacy-controller-lease.js";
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

  it.each([
    { name: "a working run", review: false, preparing: false, pauses: 1, retryReason: "requested_shutdown" },
    { name: "a working run, paused three times", review: false, preparing: false, pauses: 3, retryReason: "requested_shutdown" },
    { name: "a preparation", review: false, preparing: true, pauses: 1, retryReason: "requested_shutdown_preparation" },
    { name: "a review", review: true, preparing: false, pauses: 1, retryReason: "requested_shutdown" },
  ])("starts the retry of a requested shutdown once after a pause and a resume ($name)", async ({ review, preparing, pauses, retryReason }) => {
    const status = review ? "in_review" : "in_progress";
    const f = await seed(status, review ? "other" : "none");
    const agentId = review ? f.reviewerId : f.agentId;
    const accounting = { version: 1, failureRetries: 2, maxTurnContinuations: 0 };
    const run = await insertRun(f, { status: "running", agentId, startedAt: new Date(), nextEventSeq: 2,
      scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 2, runnerProfileJson: { adapterDispatch: { adapterType } },
      ...(preparing ? { controllerBootId: legacyControllerBootId, executionStage: "preparing",
        controllerLeaseExpiresAt: new Date(Date.now() + 60_000) } : {}) },
      { wakeReason: "issue_assigned", monitorNotes: "Keep this context", executionRetryAccounting: accounting });
    await db.update(issues).set({ executionRunId: run.id, ...(review ? {} : { checkoutRunId: run.id }) }).where(eq(issues.id, f.issueId));
    if (!preparing) await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId, runId: run.id, seq: 1,
      eventType: "adapter.invoke", payload: { adapterType } });
    await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [run.id], "requested");
    if (preparing) await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: new Date(0) }).where(eq(heartbeatRuns.id, run.id));
    const [retry] = (await readRuns(f)).filter(candidate => candidate.retryOfRunId === run.id);
    expect(retry).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: retryReason, agentId });

    for (let round = 0; round < pauses; round += 1) {
      await pause(agentId);
      await sweep(f);
      await expectWaiting(f, status, round + 2);
      await resume(agentId);
      if (round + 1 < pauses) await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    }
    await sweep(f);

    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]).toMatchObject({ agentId, status, context: { monitorNotes: "Keep this context",
      wakeReason: retry!.contextSnapshot!.wakeReason, executionRetryAccounting: { failureRetries: 2 } } });
    const runs = await readRuns(f);
    expect(runs).toHaveLength(pauses + 2);
    expect(runs.filter(candidate => candidate.scheduledRetryReason === "agent_pause_lifted")).toHaveLength(pauses);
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

  const readWakes = (f: Fixture) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
  const readEvents = (f: Fixture) => db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.companyId, f.companyId));
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1_000);

  async function requestChanges(f: Fixture) {
    const verdict = await insertRun(f, { status: "cancelled", agentId: f.reviewerId, errorCode: "issue_reassigned", createdAt: ago(300),
      startedAt: ago(300), finishedAt: ago(280), resultJson: { reassignmentStopConfirmed: true,
        executionCancellation: { state: "acknowledged", acknowledgedAt: ago(280).toISOString() },
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } }, { wakeReason: "execution_review_requested" });
    await db.insert(issueExecutionDecisions).values({ companyId: f.companyId, issueId: f.issueId, stageId: f.stageId, stageType: "review",
      actorAgentId: f.reviewerId, outcome: "changes_requested", body: "Please change this", createdByRunId: verdict.id, createdAt: ago(285) });
    return verdict;
  }

  it("starts a new review for a reviewer that already asked for changes in an earlier round", async () => {
    const f = await seed("in_review", "other");
    const verdict = await requestChanges(f);
    const stopped = await insertRun(f, { status: "cancelled", errorCode: "provider_limit_wait", createdAt: ago(270), finishedAt: ago(260),
      retryOfRunId: verdict.id, resultJson: { executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false } } },
      { wakeReason: "issue_continuation_needed" });
    await insertRun(f, { status: "succeeded", createdAt: ago(200), startedAt: ago(200), finishedAt: ago(100) });
    await pause(f.reviewerId);
    await sweep(f);
    await expectWaiting(f, "in_review", 3);
    await resume(f.reviewerId);
    await sweep(f);
    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]).toMatchObject({ agentId: f.reviewerId, stageId: f.stageId, context: { wakeReason: "execution_review_requested" } });
    const started = (await readRuns(f)).find(run => run.id === startsOf(f.issueId)[0]!.runId)!;
    expect(started).toMatchObject({ scheduledRetryReason: null, retryOfRunId: null });
    expect((await readRuns(f)).filter(run => run.retryOfRunId === verdict.id)).toMatchObject([{ id: stopped.id }]);
  }, 180_000);

  it.each(["a pending approval", "a pending card", "an open dependency", "another agent at work", "on-demand wakes disabled"] as const)(
    "does not start a review with %s, and does not record a notice on each pass", async hold => {
    const f = await seed("in_review", "other");
    let release: () => Promise<unknown>;
    if (hold === "a pending approval") {
      const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "request_board_approval", status: "pending", payload: {} }).returning();
      await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.issueId, approvalId: approval!.id });
      release = () => db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, approval!.id));
    } else if (hold === "a pending card") {
      const [card] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation",
        continuationPolicy: "none", createdByAgentId: f.agentId, payload: { version: 1, prompt: "Accept this result?" } }).returning();
      release = () => db.update(issueThreadInteractions).set({ status: "accepted", resolvedAt: new Date() }).where(eq(issueThreadInteractions.id, card!.id));
    } else if (hold === "an open dependency") {
      const [blocker] = await db.insert(issues).values({ companyId: f.companyId, title: "Open dependency", status: "backlog", issueNumber: 2 }).returning();
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blocker!.id, relatedIssueId: f.issueId, type: "blocks" });
      release = () => db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, blocker!.id));
    } else if (hold === "another agent at work") {
      const run = await insertWait(f, "ai_connection_pool_wait");
      release = () => db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
    } else {
      await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, f.reviewerId));
      release = () => db.update(agents).set({ runtimeConfig: {} }).where(eq(agents.id, f.reviewerId));
    }
    const before = (await readRuns(f)).length;
    await sweep(f, 4);
    await expectWaiting(f, "in_review", before);
    expect((await readWakes(f)).filter(wake => wake.agentId === f.reviewerId)).toHaveLength(0);
    await release();
    await sweep(f);
    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]!.agentId).toBe(f.reviewerId);
  }, 180_000);

  it.each(["a person cancelled it", "another agent worked later", "a monitor is scheduled", "it was not a pause"] as const)(
    "does not resume a stopped wait of a task in review without a reviewer when %s", async reason => {
    const f = await seed("in_review");
    await insertRun(f, { status: "cancelled", createdAt: ago(300), finishedAt: ago(200),
      ...(reason === "it was not a pause"
        ? { errorCode: "provider_limit_wait", resultJson: { executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false } } }
        : { errorCode: "agent_paused", resultJson: reason === "a person cancelled it" ? { cancelledByActorType: "user" } : {} }) });
    if (reason === "another agent worked later") await insertRun(f, { status: "succeeded", agentId: f.otherId, createdAt: ago(100), startedAt: ago(100), finishedAt: ago(50) });
    if (reason === "a monitor is scheduled") await db.update(issues).set({ monitorNextCheckAt: new Date(Date.now() + 7_200_000) }).where(eq(issues.id, f.issueId));
    const before = [(await readRuns(f)).length, (await readWakes(f)).length, (await readEvents(f)).length];
    if (reason === "a monitor is scheduled") expect(await taskInterruptionPresentation(db, await readIssue(f.issueId))).toMatchObject({ state: "failed", canRetry: true });
    await sweep(f, 4);
    await expectWaiting(f, "in_review", before[0]!);
    expect([(await readRuns(f)).length, (await readWakes(f)).length, (await readEvents(f)).length]).toEqual(before);
  }, 180_000);

  it.each(["an open dependency", "a pending card"] as const)("checks the task gates before it creates a resumed run (%s)", async hold => {
    const f = await seed("in_progress");
    await insertWait(f, "ai_connection_pool_wait");
    await pause(f.agentId);
    if (hold === "a pending card") await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", continuationPolicy: "none", createdByAgentId: f.agentId, payload: { version: 1, prompt: "Accept this result?" } });
    else {
      const [blocker] = await db.insert(issues).values({ companyId: f.companyId, title: "Open dependency", status: "backlog", issueNumber: 2 }).returning();
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blocker!.id, relatedIssueId: f.issueId, type: "blocks" });
    }
    await resume(f.agentId);
    const wakes = (await readWakes(f)).length;
    await sweep(f, 1);
    const events = (await readEvents(f)).length;
    await sweep(f, 3);
    await expectWaiting(f, "in_progress", 1);
    expect(await readWakes(f)).toHaveLength(wakes);
    expect(await readEvents(f)).toHaveLength(events);
    if (hold === "a pending card") await db.update(issueThreadInteractions).set({ status: "accepted", resolvedAt: new Date() }).where(eq(issueThreadInteractions.issueId, f.issueId));
    else await db.update(issues).set({ status: "done", completedAt: new Date() }).where(and(eq(issues.companyId, f.companyId), eq(issues.issueNumber, 2)));
    await sweep(f);
    await expectStartedOnce(f);
  }, 180_000);

  it.each([
    ["in_progress", "none", 1], ["in_progress", "none", 2], ["todo", "none", 1], ["todo", "none", 2], ["in_review", "none", 1], ["in_review", "assignee", 1],
  ] as const)("keeps the rules of a max-turn continuation when the task is %s after the pause (reviewer: %s, pauses: %s)", async (status, reviewer, pauses) => {
    const f = await seed("in_progress", reviewer);
    await insertWait(f, "max_turns_continuation", { wakeReason: "max_turns_continuation" });
    await pause(f.agentId);
    if (pauses === 2) {
      await resume(f.agentId);
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
      expect((await readRuns(f)).filter(run => run.status === "scheduled_retry")).toHaveLength(1);
      await pause(f.agentId);
    }
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    await resume(f.agentId);
    await sweep(f);
    if (status === "in_review" && reviewer === "none") {
      expect(await taskInterruptionPresentation(db, await readIssue(f.issueId))).toMatchObject({ canRetry: true });
      return expectWaiting(f, "in_review", 1);
    }
    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]!.context.wakeReason).toBe(
      status === "todo" ? "issue_assigned" : status === "in_review" ? "execution_review_requested" : "max_turns_continuation");
  }, 180_000);

  it.each([["none", false], ["none", true], ["other", false]] as const)(
    "says that the task still waits between the resume and the next sweep (reviewer: %s, message: %s)", async (reviewer, message) => {
    const f = await seed(reviewer === "none" ? "in_progress" : "in_review", reviewer);
    await insertWait(f, "ai_connection_pool_wait", {}, { agentId: f.reviewerId === f.agentId || reviewer === "other" ? f.reviewerId : f.agentId, scheduledRetryAt: ago(5) });
    const agentId = reviewer === "other" ? f.reviewerId : f.agentId;
    await pause(agentId);
    if (message) await sendMessage(f);
    await resume(agentId);
    await db.update(agentWakeupRequests).set({ requestedAt: ago(60) }).where(eq(agentWakeupRequests.companyId, f.companyId));
    expect(await taskInterruptionPresentation(db, await readIssue(f.issueId))).toMatchObject({ state: "working", responsibility: "system",
      canRetry: false, retryWait: { reason: "agent_pause_lifted" } });
  }, 180_000);

  it.each(["it started before the pause", "a person cancelled it", "another agent owns the task"] as const)(
    "still shows a stopped run as a failure when %s", async reason => {
    const f = await seed("in_progress");
    const run = await insertRun(f, { status: "cancelled", errorCode: "agent_paused", finishedAt: ago(60),
      ...(reason === "it started before the pause" ? { startedAt: ago(120) } : {}),
      ...(reason === "a person cancelled it" ? { resultJson: { cancelledByActorType: "user" } } : {}) });
    if (reason === "another agent owns the task") await db.update(issues).set({ assigneeAgentId: f.otherId }).where(eq(issues.id, f.issueId));
    expect(await taskInterruptionPresentation(db, await readIssue(f.issueId))).toMatchObject({ state: "failed", canRetry: true, observedRunId: run.id });
  }, 180_000);

  it.each([["openai_dot", "in_progress"], ["muse", "in_progress"], ["openai_dot", "in_review"], ["muse", "in_review"]] as const)(
    "does not promise an automatic resume for a %s agent when the task is %s", async (provider, status) => {
    const f = await seed(status);
    await db.update(agents).set({ adapterConfig: { provider } }).where(eq(agents.id, f.agentId));
    await insertRun(f, { status: "cancelled", errorCode: "agent_paused", createdAt: ago(300), finishedAt: ago(200) });
    expect(await taskInterruptionPresentation(db, await readIssue(f.issueId))).toMatchObject({ state: "failed", canRetry: true });
    await sweep(f);
    expect(startsOf(f.issueId)).toHaveLength(0);
    expect(await readRuns(f)).toHaveLength(1);
    expect((await readIssue(f.issueId)).status).toBe(status === "in_progress" ? "blocked" : "in_review");
    expect(await readActions(f)).toHaveLength(status === "in_progress" ? 1 : 0);
  }, 180_000);

  async function handOff(f: Fixture, values: RunValues = {}) {
    const run = await insertRun(f, { status: "cancelled", errorCode: "issue_reassigned", createdAt: ago(120), startedAt: ago(120), finishedAt: ago(60),
      resultJson: { reassignmentStopConfirmed: true }, ...values }, { wakeReason: "issue_assigned" });
    await db.update(issues).set({ status: "in_review", assigneeAgentId: f.reviewerId }).where(eq(issues.id, f.issueId));
    return run;
  }
  const readInterruption = async (f: Fixture) => taskInterruptionPresentation(db, await readIssue(f.issueId));

  it.each(["first review", "later round"] as const)("does not show the handoff to a paused reviewer as a failure after the resume (%s)", async round => {
    const f = await seed("in_progress", "other");
    if (round === "later round") await requestChanges(f);
    await pause(f.reviewerId);
    const run = await handOff(f);
    await sweep(f);
    expect(await readInterruption(f)).toMatchObject({ state: "waiting_for_user", userAction: "resume", canRetry: false });
    await resume(f.reviewerId);
    expect(await readInterruption(f)).toMatchObject({ state: "working", responsibility: "system", canRetry: false, observedRunId: run.id,
      retryWait: { reason: "review_start", message: expect.stringContaining("starts automatically") } });
    await sweep(f);
    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]).toMatchObject({ agentId: f.reviewerId, stageId: f.stageId });
  }, 180_000);

  it.each(["a pending card", "an open dependency", "on-demand wakes disabled", "a recovery decision", "an unfinished goal"] as const)(
    "does not promise a review that waits for %s, and does not show a failure", async hold => {
    const f = await seed("in_progress", "other");
    await handOff(f);
    if (hold === "a pending card") await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", continuationPolicy: "none", createdByAgentId: f.agentId, payload: { version: 1, prompt: "Accept this result?" } });
    else if (hold === "an open dependency") {
      const [blocker] = await db.insert(issues).values({ companyId: f.companyId, title: "Open dependency", status: "backlog", issueNumber: 2 }).returning();
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blocker!.id, relatedIssueId: f.issueId, type: "blocks" });
    } else if (hold === "on-demand wakes disabled") {
      await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, f.reviewerId));
    } else if (hold === "a recovery decision") {
      await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId, kind: "stranded_assigned_issue", status: "active",
        ownerType: "board", cause: "configuration_incomplete", fingerprint: randomUUID(), nextAction: "Decide", evidence: {} });
    } else await db.insert(agentTaskSessions).values({ companyId: f.companyId, agentId: f.reviewerId, adapterType, taskKey: f.issueId, goalStatus: "paused" });
    const presentation = await readInterruption(f);
    expect(presentation).toMatchObject({ state: "resolved", canRetry: false });
    expect(presentation).not.toHaveProperty("retryWait");
    await sweep(f);
    expect(startsOf(f.issueId)).toHaveLength(0);
  }, 180_000);

  it.each(["the reviewer failed", "the reviewer failed before a late run of the worker", "the worker failed"] as const)(
    "still shows a failure with Retry in a pending review when %s", async reason => {
    const f = await seed("in_progress", "other");
    await handOff(f, reason === "the worker failed" ? { status: "failed", errorCode: "adapter_failed", resultJson: {} }
      : reason === "the reviewer failed" ? {} : { createdAt: ago(20), startedAt: ago(20), finishedAt: ago(15) });
    if (reason !== "the worker failed") await insertRun(f, { status: "failed", agentId: f.reviewerId, errorCode: "adapter_failed",
      createdAt: ago(50), startedAt: ago(50), finishedAt: ago(40) });
    expect(await readInterruption(f)).toMatchObject({ state: "failed", canRetry: true });
  }, 180_000);

  it.each([true, false])("promises a resume without a reviewer only when the sweep resumes it (chat evidence clear: %s)", async clear => {
    const f = await seed("in_review");
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, status: "cancelled",
      source: clear ? "assignment" : "automation", reason: clear ? "issue_assigned" : "issue_continuation_needed",
      requestedByActorType: "system", payload: { issueId: f.issueId } }).returning();
    await insertRun(f, { status: "cancelled", errorCode: "agent_paused", createdAt: ago(300), finishedAt: ago(200), wakeupRequestId: wake!.id });
    expect(await readInterruption(f)).toMatchObject(clear ? { state: "working", canRetry: false, retryWait: { reason: "agent_pause_lifted" } }
      : { state: "failed", canRetry: true });
    await sweep(f);
    expect(startsOf(f.issueId)).toHaveLength(clear ? 1 : 0);
  }, 180_000);

  async function sendMessage(f: Fixture) {
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorUserId: f.userId, body: "Also do this." }).returning();
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, commentId: comment!.id, mutation: "comment" }, requestedByActorType: "user", requestedByActorId: f.userId,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId: comment!.id, wakeCommentId: comment!.id,
        wakeReason: "issue_commented", source: "issue.comment" } }).catch(() => null);
    return comment!.id;
  }

  it("delivers a message that arrived during the pause once, in one run", async () => {
    const f = await seed("in_progress");
    await insertWait(f, "ai_connection_pool_wait", { wakeReason: "issue_assigned" });
    await pause(f.agentId);
    const commentId = await sendMessage(f);
    await sweep(f);
    expect(startsOf(f.issueId)).toHaveLength(0);
    await resume(f.agentId);
    await sweep(f, 4);
    await expectStartedOnce(f);
    expect(startsOf(f.issueId)[0]!.context).toMatchObject({ wakeReason: "issue_commented", wakeCommentIds: [commentId] });
  }, 180_000);

  it.each([
    ["is held by its budget and by a person", { status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual", "budget"], pauseReason: "manual", pausedAt: new Date() }],
    ["is paused by a person and by its company", { status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual", "company_paused"], pauseReason: "manual", pausedAt: new Date() }],
    ["was terminated during a pause by a person", { status: "terminated", lifecycleState: "terminated", lifecycleHolds: ["manual"] }],
    ["is held by its budget", { status: "paused", lifecycleState: "paused", lifecycleHolds: ["budget"], pauseReason: "budget", pausedAt: new Date() }],
    ["is terminated", { status: "terminated", lifecycleState: "terminated" }],
  ] as const)("still escalates a review whose reviewer %s", async (_label, values) => {
    const f = await seed("in_review", "other");
    await db.update(agents).set({ ...values, lifecycleHolds: "lifecycleHolds" in values ? [...values.lifecycleHolds] : [] })
      .where(eq(agents.id, f.reviewerId));
    if ("lifecycleHolds" in values && (values.lifecycleHolds as readonly string[]).includes("budget")) {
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
