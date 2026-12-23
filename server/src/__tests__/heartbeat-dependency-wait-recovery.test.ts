import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issueRecoveryActions, issueRelations, issueThreadInteractions, issues } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { issueService } from "../services/issues.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping dependency wait recovery tests: ${recoveryPostgresSupport.reason}`);

describePostgres("recovery of a task that waits for its blockers", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatched: string[] = [];
  const reviewStarts = new Map<string, { status: string; executionState: unknown; context: Record<string, unknown> }>();
  const oldHome = process.env.CORPFORGE_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-dependency-wait-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-dependency-wait-"));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.push(input.runId);
        const [issue] = await db.select().from(issues).where(eq(issues.id, String(input.context.issueId)));
        if (issue!.status === "in_review") {
          reviewStarts.set(input.runId, { status: issue!.status, executionState: issue!.executionState, context: { ...input.context } });
          const verdict = applyIssueExecutionPolicyTransition({ issue: issue!, policy: normalizeIssueExecutionPolicy(issue!.executionPolicy),
            requestedStatus: "done", requestedAssigneePatch: {}, actor: { agentId: input.agent.id }, commentBody: "Approved" });
          await db.update(issues).set({ status: "done", ...verdict.patch }).where(eq(issues.id, issue!.id));
        } else {
          await db.update(issues).set({ status: "done" }).where(eq(issues.id, issue!.id));
        }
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

  async function seed(status: "todo" | "in_progress" | "in_review", retryReason = "transient_failure") {
    const companyId = randomUUID(), agentId = randomUUID(), blockerId = randomUUID(), issueId = randomUUID(), retryId = randomUUID(), stageId = randomUUID();
    const executorId = status === "in_review" ? randomUUID() : agentId;
    const userId = `dependency-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Dependency wait fixture", issuePrefix: `D${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Morgan", adapterType, adapterConfig: {}, status: "idle" });
    if (executorId !== agentId) await db.insert(agents).values({ id: executorId, companyId, name: "Riley", adapterType, adapterConfig: {}, status: "idle" });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Blocker", status: "backlog", responsibleUserId: userId, issueNumber: 1 },
      { id: issueId, companyId, title: "Dependent", status, assigneeAgentId: executorId, responsibleUserId: userId, issueNumber: 2,
        ...(status === "in_review" ? {
          executionPolicy: { mode: "normal", commentRequired: true, stages: [{ id: stageId, type: "review", approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "agent", agentId, userId: null }] }] },
          executionState: { status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
            currentParticipant: { type: "agent", agentId, userId: null }, returnAssignee: { type: "agent", agentId: executorId, userId: null },
            completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null },
        } : {}) },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" });
    await db.insert(heartbeatRuns).values({ id: retryId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
      status: "scheduled_retry", scopeKind: "issue", issueId, responsibleUserId: userId,
      scheduledRetryAt: new Date(Date.now() - 1_000), scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 2,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: retryReason === "transient_failure" ? "transient_failure_retry" : retryReason, retryReason } });
    await heartbeat.promoteDueScheduledRetries();
    const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retryId));
    expect(retry).toMatchObject({ status: "cancelled", errorCode: "issue_dependencies_blocked", startedAt: null });
    return { companyId, agentId, executorId, blockerId, issueId, retryId, stageId };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;
  const sweep = (f: Fixture) => heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
  const readIssue = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const readActions = (f: Fixture) => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
  const startedRuns = async (f: Fixture) => {
    const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, f.agentId)));
    const ids = new Set(rows.map(row => row.id));
    return dispatched.filter(id => ids.has(id));
  };

  it.each(["todo", "in_progress"] as const)("keeps a %s task waiting and starts it once when its blocker is done", async status => {
    const f = await seed(status);
    await sweep(f);
    await sweep(f);
    expect((await readIssue(f)).status).toBe(status);
    expect(await readActions(f)).toHaveLength(0);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(0);
    expect(await startedRuns(f)).toHaveLength(0);

    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.blockerId));
    expect((await issueService(db).listWakeableBlockedDependents(f.blockerId)).map(row => row.id)).toEqual([f.issueId]);
    await sweep(f);
    await heartbeat.drainActiveRunExecutions();
    await sweep(f);
    await heartbeat.drainActiveRunExecutions();
    expect(await startedRuns(f)).toHaveLength(1);
    expect((await readIssue(f)).status).toBe("done");
    expect(await readActions(f)).toHaveLength(0);
  }, 180_000);

  it("starts the task when its blocker is removed", async () => {
    const f = await seed("todo");
    await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, f.issueId));
    await sweep(f);
    await heartbeat.drainActiveRunExecutions();
    expect(await startedRuns(f)).toHaveLength(1);
    expect((await readIssue(f)).status).toBe("done");
  }, 180_000);

  it("still escalates when a cancelled blocker can never resolve", async () => {
    const f = await seed("todo");
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, f.blockerId));
    await sweep(f);
    expect((await readIssue(f)).status).toBe("blocked");
    expect(await readActions(f)).toHaveLength(1);
    expect(await startedRuns(f)).toHaveLength(0);
  }, 180_000);

  const reviewRetryReasons = ["execution_review_participant_recovery", "transient_failure"] as const;
  const readComments = (f: Fixture) => db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
  const readRuns = (f: Fixture) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
  const sweepTwice = async (f: Fixture) => {
    for (let pass = 0; pass < 2; pass += 1) {
      await sweep(f);
      await heartbeat.drainActiveRunExecutions();
    }
  };
  const expectReviewWaiting = async (f: Fixture, runCount = 1) => {
    expect((await readIssue(f)).status).toBe("in_review");
    expect(await readActions(f)).toHaveLength(0);
    expect(await readComments(f)).toHaveLength(0);
    expect(await readRuns(f)).toHaveLength(runCount);
  };
  const expectReviewerDecidedOnce = async (f: Fixture) => {
    const started = await startedRuns(f);
    expect(started).toHaveLength(1);
    const start = reviewStarts.get(started[0]!);
    expect(start).toMatchObject({ status: "in_review", executionState: { status: "pending", currentStageId: f.stageId },
      context: { wakeReason: "issue_blockers_resolved", executionStage: { wakeRole: "reviewer", stageId: f.stageId,
        stageType: "review", currentParticipant: { agentId: f.agentId }, returnAssignee: { agentId: f.executorId },
        allowedActions: ["approve", "request_changes"] } } });
    expect(await readIssue(f)).toMatchObject({ status: "done", executionState: { status: "completed", lastDecisionOutcome: "approved" } });
    expect(await readActions(f)).toHaveLength(0);
  };

  it.each(reviewRetryReasons)("keeps a review waiting after a cancelled %s run and starts the reviewer once", async reason => {
    const f = await seed("in_review", reason);
    await sweepTwice(f);
    await sweep(f);
    await expectReviewWaiting(f);

    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.blockerId));
    await sweepTwice(f);
    await expectReviewerDecidedOnce(f);
  }, 180_000);

  it("starts the reviewer when the blocker is already done at the first sweep", async () => {
    const f = await seed("in_review", "execution_review_participant_recovery");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.blockerId));
    await sweepTwice(f);
    await expectReviewerDecidedOnce(f);
  }, 180_000);

  it("starts the reviewer when the blocker is removed", async () => {
    const f = await seed("in_review", "execution_review_participant_recovery");
    await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, f.issueId));
    await sweepTwice(f);
    await expectReviewerDecidedOnce(f);
  }, 180_000);

  const insertExecutorRun = (f: Fixture, values: Partial<typeof heartbeatRuns.$inferInsert>) => db.insert(heartbeatRuns).values({
    companyId: f.companyId, agentId: f.executorId, invocationSource: "automation", triggerDetail: "system", scopeKind: "issue",
    issueId: f.issueId, status: "cancelled", finishedAt: new Date(), createdAt: new Date(Date.now() + 1_000),
    contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_blockers_resolved" }, ...values });

  it("follows the reviewer's wait when another agent has the latest run", async () => {
    const f = await seed("in_review", "execution_review_participant_recovery");
    await insertExecutorRun(f, { errorCode: "issue_review_participant_changed" });
    await sweepTwice(f);
    await expectReviewWaiting(f, 2);

    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.blockerId));
    await sweepTwice(f);
    await expectReviewerDecidedOnce(f);
  }, 180_000);

  it("hands a review that started and failed to the board while its blocker is open", async () => {
    const f = await seed("in_review", "execution_review_participant_recovery");
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "adapter_failed", startedAt: new Date(), finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, f.retryId));
    await sweepTwice(f);
    expect(await readActions(f)).toMatchObject([{ ownerType: "board", status: "active", cause: "legacy_execution_requires_reconciliation" }]);
    expect(await startedRuns(f)).toHaveLength(0);
  }, 180_000);

  it("escalates a review cancelled for another reason when another agent's latest run waits for the blocker", async () => {
    const f = await seed("in_review", "execution_review_participant_recovery");
    await db.update(heartbeatRuns).set({ errorCode: "issue_execution_lock_changed" }).where(eq(heartbeatRuns.id, f.retryId));
    await insertExecutorRun(f, { errorCode: "issue_dependencies_blocked" });
    await sweepTwice(f);
    expect((await readIssue(f)).status).toBe("blocked");
    expect(await readActions(f)).toMatchObject([{ status: "active", cause: "execution_review_participant_recovery" }]);
    expect(await startedRuns(f)).toHaveLength(0);
  }, 180_000);

  it.each(reviewRetryReasons)("escalates a review with a cancelled blocker after a %s run", async reason => {
    const f = await seed("in_review", reason);
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, f.blockerId));
    await sweep(f);
    expect((await readIssue(f)).status).toBe("blocked");
    expect(await readActions(f)).toHaveLength(1);
    expect(await startedRuns(f)).toHaveLength(0);
  }, 180_000);

  it("still escalates a waiting review whose reviewer is paused", async () => {
    const f = await seed("in_review", "execution_review_participant_recovery");
    await db.update(agents).set({ status: "paused", pauseReason: "manual" }).where(eq(agents.id, f.agentId));
    await sweep(f);
    expect((await readIssue(f)).status).toBe("blocked");
    expect(await readActions(f)).toHaveLength(1);
  }, 180_000);

  it.each(["wake_assignee", "wake_assignee_on_accept"] as const)("keeps a review with a pending %s card waiting", async continuationPolicy => {
    const f = await seed("in_review", "execution_review_participant_recovery");
    await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, f.issueId));
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation",
      status: "pending", continuationPolicy, payload: { version: 1, prompt: "Merge the pull request" } });
    await sweepTwice(f);
    await expectReviewWaiting(f);
  }, 180_000);

  it("starts the reviewer's recovery run while the task has a future monitor", async () => {
    const f = await seed("in_review", "execution_review_participant_recovery");
    await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, f.issueId));
    await db.update(heartbeatRuns).set({ status: "succeeded", errorCode: null, error: null, startedAt: new Date(), finishedAt: new Date(),
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "execution_review_requested" } })
      .where(eq(heartbeatRuns.id, f.retryId));
    await insertExecutorRun(f, { errorCode: "issue_review_participant_changed" });
    const nextCheckAt = new Date(Date.now() + 3_600_000);
    await db.update(issues).set({ monitorNextCheckAt: nextCheckAt, executionPolicy: { ...(await readIssue(f)).executionPolicy,
      monitor: { nextCheckAt: nextCheckAt.toISOString(), scheduledBy: "assignee", kind: "external_service", serviceName: "ci" } } })
      .where(eq(issues.id, f.issueId));
    await sweepTwice(f);
    const started = await startedRuns(f);
    expect(started).toHaveLength(1);
    expect(reviewStarts.get(started[0]!)).toMatchObject({ context: { retryReason: "execution_review_participant_recovery" } });
    expect((await readIssue(f)).status).toBe("done");
    expect(await readActions(f)).toHaveLength(0);
  }, 180_000);
});
