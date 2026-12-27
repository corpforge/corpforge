import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@corpforge/db";
import { createRunDispatch } from "../modules/run-dispatch/index.js";
import { adapterExecutionControls, createAdapterExecutionControl } from "../services/adapter-execution-control.js";
import { executionFailureRetryCount } from "../services/execution-recovery-attempt.js";
import { heartbeatService } from "../services/heartbeat.js";
import { legacyControllerBootId } from "../services/legacy-controller-lease.js";
import type { ServerShutdownCause } from "../services/server-shutdown-cause.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("server shutdowns and the failure retry budget", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("corpforge-requested-shutdown-");
    db = createDb(temporary.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  type Fixture = { companyId: string; agentId: string; issueId: string; runId: string; status: string };

  async function seed(options: {
    review?: boolean;
    adapterType?: string;
    context?: Record<string, unknown>;
    failures?: number;
  } = {}): Promise<Fixture> {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const authorId = randomUUID();
    const adapterType = options.adapterType ?? "claude_local";
    const status = options.review ? "in_review" : "in_progress";
    await db.insert(companies).values({ id: companyId, name: "Shutdown company", issuePrefix: `S${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Worker", role: "engineer", status: "running", adapterType, adapterConfig: {},
        runtimeConfig: {}, permissions: {} },
      { id: authorId, companyId, name: "Author", role: "engineer", status: "idle", adapterType, adapterConfig: {},
        runtimeConfig: {}, permissions: {} },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Work across shutdowns", status, priority: "medium",
      assigneeAgentId: options.review ? authorId : agentId, responsibleUserId: "responsible-user",
      ...(options.review ? { executionState: { status: "pending", currentStageId: randomUUID(), currentStageIndex: 0,
        currentStageType: "review", currentParticipant: { type: "agent", agentId, userId: null },
        returnAssignee: { type: "agent", agentId: authorId, userId: null }, reviewRequest: null, completedStageIds: [],
        lastDecisionId: null, lastDecisionOutcome: null } } : {}) });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, scopeKind: "issue", issueId, status: "running",
      invocationSource: "assignment", triggerDetail: "system", responsibleUserId: "responsible-user", startedAt: new Date(),
      runnerProfileJson: { adapterDispatch: { adapterType } },
      ...(options.failures ? { scheduledRetryAttempt: options.failures, scheduledRetryReason: "transient_failure" } : {}),
      contextSnapshot: { issueId, taskId: issueId, ...options.context,
        ...(options.failures ? { executionRetryAccounting: { version: 1, failureRetries: options.failures, maxTurnContinuations: 0 } } : {}) } });
    await db.update(issues).set({ executionRunId: runId, ...(options.review ? {} : { checkoutRunId: runId }) })
      .where(eq(issues.id, issueId));
    const fixture = { companyId, agentId, issueId, runId, status };
    await recordInvocation(fixture, runId, adapterType);
    return fixture;
  }

  async function recordInvocation(f: Fixture, runId: string, adapterType = "claude_local") {
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId, seq: 900,
      eventType: "adapter.invoke", payload: { adapterType } });
  }

  const readRun = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  const readIssue = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const successorsOf = (runId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
  const holdsOf = (f: Fixture) => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
  const liveRunsOf = (f: Fixture) => db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.issueId, f.issueId),
    inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"])));

  const shutDown = (runId: string, cause?: ServerShutdownCause) =>
    heartbeatService(db).drainRunningRunsForShutdown("SIGTERM", new Date(), [runId], cause);

  async function startAgain(f: Fixture, scheduledRunId: string) {
    const due = new Date(Date.now() + 60 * 60_000);
    await createRunDispatch(db).promoteDueScheduledRetries({ now: due, cutoff: null });
    await createRunDispatch(db).promoteDueScheduledRetries({ now: due, cutoff: null });
    expect(await liveRunsOf(f)).toEqual([expect.objectContaining({ id: scheduledRunId, status: "queued" })]);
    await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(),
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } } }).where(eq(heartbeatRuns.id, scheduledRunId));
    await recordInvocation(f, scheduledRunId);
    await db.update(issues).set({ executionRunId: scheduledRunId,
      ...(f.status === "in_progress" ? { checkoutRunId: scheduledRunId } : {}) }).where(eq(issues.id, f.issueId));
  }

  async function shutDownAndReturn(f: Fixture, runId: string, cause?: ServerShutdownCause) {
    const drained = await shutDown(runId, cause);
    expect(drained.interruptedRunIds).toEqual([runId]);
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    const successors = await successorsOf(runId);
    expect(successors.length).toBeLessThanOrEqual(1);
    return successors[0] ?? null;
  }

  async function failAndReturn(f: Fixture, runId: string) {
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "adapter_failed", error: "The provider failed",
      finishedAt: new Date(), resultJson: { conversationContinuation: "continue_conversation_v1" } })
      .where(eq(heartbeatRuns.id, runId));
    await heartbeatService(db).scheduleBoundedRetry(runId);
    return (await successorsOf(runId))[0] ?? null;
  }

  it.each([{ name: "a working agent", review: false }, { name: "a reviewer", review: true }])(
    "keeps $name going through ten requested shutdowns in a row", async ({ review }) => {
      const f = await seed({ review });
      const before = await readIssue(f);
      let runId = f.runId;
      for (let shutdown = 1; shutdown <= 10; shutdown += 1) {
        const successor = await shutDownAndReturn(f, runId, "requested");
        expect(successor, `shutdown ${shutdown}`).toMatchObject({ status: "scheduled_retry", agentId: f.agentId });
        expect(executionFailureRetryCount(successor!)).toBe(0);
        await startAgain(f, successor!.id);
        runId = successor!.id;
      }
      const after = await readIssue(f);
      expect(after.status).toBe(f.status);
      expect(after.executionState).toEqual(before.executionState);
      expect(after.assigneeAgentId).toBe(before.assigneeAgentId);
      expect(await holdsOf(f)).toEqual([]);
    }, 120_000);

  it("keeps a requested shutdown free when an adapter control settles the run", async () => {
    const f = await seed({ failures: 2 });
    let runId = f.runId;
    for (let shutdown = 1; shutdown <= 3; shutdown += 1) {
      const controlledRunId = runId;
      const control = createAdapterExecutionControl();
      control.controller.signal.addEventListener("abort", () => control.finish());
      adapterExecutionControls.set(controlledRunId, control);
      try {
        const successor = await shutDownAndReturn(f, runId, "requested");
        expect(control.controller.signal.aborted).toBe(true);
        expect(successor, `shutdown ${shutdown}`).toMatchObject({ scheduledRetryReason: "requested_shutdown" });
        expect(executionFailureRetryCount(successor!)).toBe(2);
        await startAgain(f, successor!.id);
        runId = successor!.id;
      } finally {
        control.finish();
        adapterExecutionControls.delete(controlledRunId);
      }
    }
  }, 60_000);

  it("keeps the shutdown cause in every projection that a run is read with", async () => {
    const f = await seed();
    await shutDown(f.runId, "requested");
    const heartbeat = heartbeatService(db);
    const evidence = await heartbeat.getRun(f.runId, { includeExecutionEvidence: true });
    expect(evidence?.resultJson).toMatchObject({ serverShutdownCause: "requested" });
    const saved = (await readRun(f.runId)).resultJson;
    await db.update(heartbeatRuns).set({ resultJson: { ...saved, providerOutput: randomBytes(100_000).toString("hex") } })
      .where(eq(heartbeatRuns.id, f.runId));
    expect((await heartbeat.getRun(f.runId))?.resultJson).toMatchObject({ truncated: true, serverShutdownCause: "requested" });
  }, 60_000);

  it.each(["server_error", "signal", "host_lost", undefined] as const)(
    "spends the failure budget when the shutdown cause is %s", async cause => {
      const f = await seed();
      let runId = f.runId;
      for (const attempt of [1, 2]) {
        const successor = await shutDownAndReturn(f, runId, cause);
        expect(successor).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: attempt });
        await startAgain(f, successor!.id);
        runId = successor!.id;
      }
      expect(await shutDownAndReturn(f, runId, cause)).toBeNull();
      expect((await readIssue(f)).status).toBe("blocked");
    }, 60_000);

  it("counts only the real failures when they mix with requested shutdowns", async () => {
    const f = await seed();
    let runId = f.runId;
    const requestedShutdowns = async (failures: number) => {
      for (let shutdown = 0; shutdown < 3; shutdown += 1) {
        const successor = await shutDownAndReturn(f, runId, "requested");
        expect(executionFailureRetryCount(successor!)).toBe(failures);
        await startAgain(f, successor!.id);
        runId = successor!.id;
      }
    };
    await requestedShutdowns(0);
    for (const failures of [1, 2]) {
      const successor = await failAndReturn(f, runId);
      expect(successor).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: failures });
      await startAgain(f, successor!.id);
      runId = successor!.id;
      await requestedShutdowns(failures);
    }
    expect(await failAndReturn(f, runId)).toBeNull();
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect((await readIssue(f)).status).toBe("blocked");
  }, 120_000);

  it("keeps manual review for a run whose actions may have happened", async () => {
    const f = await seed({ adapterType: "process" });
    expect(await shutDownAndReturn(f, f.runId, "requested")).toBeNull();
    expect(await holdsOf(f)).toEqual([
      expect.objectContaining({ cause: "legacy_execution_requires_reconciliation", ownerType: "board" }),
    ]);
  }, 60_000);

  it("keeps manual review for a run whose files were not restored", async () => {
    const f = await seed();
    await db.update(heartbeatRuns).set({ resultJson: { workspaceRestoreFailure: "restore_unsafe_archive" } })
      .where(eq(heartbeatRuns.id, f.runId));
    expect(await shutDownAndReturn(f, f.runId, "requested")).toBeNull();
    expect(await holdsOf(f)).toHaveLength(1);
  }, 60_000);

  it("resumes a preparation that already carried two failures, without a limit of its own", async () => {
    const f = await seed({ adapterType: "process", failures: 2 });
    await db.update(heartbeatRuns).set({ controllerBootId: legacyControllerBootId, executionStage: "preparing",
      controllerLeaseExpiresAt: new Date(Date.now() + 60_000),
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, executionRetryAccounting: { version: 1, failureRetries: 2,
        maxTurnContinuations: 0, interruptedPreparations: 12 } } }).where(eq(heartbeatRuns.id, f.runId));
    await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.runId));
    const successor = await shutDownAndReturn(f, f.runId, "requested");
    expect((await readRun(f.runId)).resultJson?.executionRecovery).toEqual({ kind: "bootstrap", providerWorkStarted: false });
    expect(successor).toMatchObject({ status: "scheduled_retry" });
    expect(executionFailureRetryCount(successor!)).toBe(2);
    expect(await holdsOf(f)).toEqual([]);
  }, 60_000);

  it("does not start a preparation again on a task that was blocked in the meantime", async () => {
    const f = await seed({ adapterType: "process" });
    await db.update(heartbeatRuns).set({ controllerBootId: legacyControllerBootId, executionStage: "preparing",
      controllerLeaseExpiresAt: new Date(Date.now() + 60_000) }).where(eq(heartbeatRuns.id, f.runId));
    await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.runId));
    const successor = await shutDownAndReturn(f, f.runId, "requested");
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, f.issueId));
    await createRunDispatch(db).promoteDueScheduledRetries({ now: new Date(Date.now() + 60 * 60_000), cutoff: null });
    expect((await readRun(successor!.id)).status).toBe("cancelled");
  }, 60_000);

  it.each([
    { name: "continuation", review: false, retryReason: "issue_continuation_needed" },
    { name: "review", review: true, retryReason: "execution_review_participant_recovery" },
  ])("resumes a $name recovery run when the shutdown ended before its retry was saved", async ({ review, retryReason }) => {
    const f = await seed({ review, context: { retryReason } });
    await shutDown(f.runId, "requested");
    const [lost] = await successorsOf(f.runId);
    await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(eq(issues.id, f.issueId));
    await db.update(agentWakeupRequests).set({ runId: null }).where(eq(agentWakeupRequests.runId, lost!.id));
    await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, lost!.id));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, lost!.id));
    await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));

    await heartbeatService(db).reconcileStrandedAssignedIssues();
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(await liveRunsOf(f)).toEqual([expect.objectContaining({ retryOfRunId: f.runId, status: "scheduled_retry" })]);
    expect((await readIssue(f)).status).toBe(f.status);
  }, 60_000);

  it.each([false, true])("leaves a paused agent paused and its task unblocked (reviewer: %s)", async review => {
    const f = await seed({ review, context: {
      retryReason: review ? "execution_review_participant_recovery" : "issue_continuation_needed" } });
    await db.update(agents).set({ status: "paused", pauseReason: "manual" }).where(eq(agents.id, f.agentId));
    await shutDown(f.runId, "requested");
    expect(await liveRunsOf(f)).toEqual([]);
    expect((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]!.status).toBe("paused");
    expect((await readIssue(f)).status).toBe(f.status);
  }, 60_000);

  it("charges a shutdown saved by a release that did not record its cause", async () => {
    const f = await seed();
    await db.update(heartbeatRuns).set({ status: "interrupted", errorCode: "server_shutdown_interrupted", finishedAt: new Date(),
      error: "Interrupted by graceful server shutdown (SIGTERM)",
      resultJson: { stopReason: "interrupted", conversationContinuation: "continue_conversation_v1" } })
      .where(eq(heartbeatRuns.id, f.runId));
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(await successorsOf(f.runId)).toEqual([
      expect.objectContaining({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 }),
    ]);
  }, 60_000);

  it("keeps the failures of a retry chain saved by the previous release", async () => {
    const f = await seed({ failures: 2 });
    const successor = await shutDownAndReturn(f, f.runId, "requested");
    expect(executionFailureRetryCount(successor!)).toBe(2);
    await startAgain(f, successor!.id);
    expect(await shutDownAndReturn(f, successor!.id, "signal")).toBeNull();
    expect((await readIssue(f)).status).toBe("blocked");
  }, 60_000);
});
