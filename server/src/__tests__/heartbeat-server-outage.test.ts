import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  issueThreadInteractions,
} from "@corpforge/db";
import { createRunDispatch, isResolvedInteractionContinuationWakeContext } from "../modules/run-dispatch/index.js";
import { currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { executionFailureRetryCount, executionRetryAccounting } from "../services/execution-recovery-attempt.js";
import { heartbeatService } from "../services/heartbeat.js";
import * as hotRestart from "../services/hot-restart.js";
import * as controllerLease from "../services/legacy-controller-lease.js";
import { recoveryService } from "../services/recovery/service.js";
import type { ServerShutdownCause } from "../services/server-shutdown-cause.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
const DEAD_CHILD_PID = 2_000_000_004;
const DEAD_SERVER_PID = 2_000_000_008;
const STARTED_AT = new Date("2026-12-24T09:00:00.000Z");

suite("server outages and the outage limit of a task", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("corpforge-server-outage-");
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Responsible User",
      email: "responsible-user@example.test", emailVerified: true, createdAt: STARTED_AT, updatedAt: STARTED_AT });
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  type Fixture = { companyId: string; agentId: string; issueId: string; runId: string; status: string; adapterType: string };

  async function seed(options: {
    review?: boolean;
    adapterType?: string;
    failures?: number;
    accounting?: Record<string, unknown>;
    context?: Record<string, unknown>;
    heartbeat?: Record<string, unknown>;
  } = {}): Promise<Fixture> {
    const companyId = randomUUID(), agentId = randomUUID(), authorId = randomUUID();
    const adapterType = options.adapterType ?? "claude_local";
    await db.insert(companies).values({ id: companyId, name: "Outage company", issuePrefix: `O${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Worker", role: "engineer", status: "running", adapterType, adapterConfig: {},
        runtimeConfig: options.heartbeat ? { heartbeat: options.heartbeat } : {}, permissions: {} },
      { id: authorId, companyId, name: "Author", role: "engineer", status: "idle", adapterType, adapterConfig: {},
        runtimeConfig: {}, permissions: {} },
    ]);
    return addTask({ companyId, agentId, authorId, adapterType }, options);
  }

  async function addTask(owner: { companyId: string; agentId: string; authorId?: string; adapterType: string },
    options: { review?: boolean; failures?: number; accounting?: Record<string, unknown>; context?: Record<string, unknown> } = {}): Promise<Fixture> {
    const { companyId, agentId, adapterType } = owner;
    const issueId = randomUUID(), runId = randomUUID();
    const status = options.review ? "in_review" : "in_progress";
    await db.insert(issues).values({ id: issueId, companyId, title: "Work across outages", status, priority: "medium",
      assigneeAgentId: options.review ? owner.authorId! : agentId, responsibleUserId: "responsible-user",
      ...(options.review ? { executionState: { status: "pending", currentStageId: randomUUID(), currentStageIndex: 0,
        currentStageType: "review", currentParticipant: { type: "agent", agentId, userId: null },
        returnAssignee: { type: "agent", agentId: owner.authorId!, userId: null }, reviewRequest: null, completedStageIds: [],
        lastDecisionId: null, lastDecisionOutcome: null } } : {}) });
    const accounting = options.accounting
      ?? (options.failures ? { version: 1, failureRetries: options.failures, maxTurnContinuations: 0 } : null);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, scopeKind: "issue", issueId, status: "queued",
      invocationSource: "assignment", triggerDetail: "system", responsibleUserId: "responsible-user",
      ...(options.failures ? { scheduledRetryAttempt: options.failures, scheduledRetryReason: "transient_failure" } : {}),
      contextSnapshot: { issueId, taskId: issueId, ...options.context, ...(accounting ? { executionRetryAccounting: accounting } : {}) } });
    const fixture = { companyId, agentId, issueId, runId, status, adapterType };
    await startWork(fixture, runId);
    return fixture;
  }

  async function startWork(f: Fixture, runId: string) {
    await db.update(heartbeatRuns).set({ status: "running", startedAt: STARTED_AT, updatedAt: STARTED_AT,
      executionStage: "dispatching", controllerBootId: controllerLease.legacyControllerBootId,
      controllerLeaseExpiresAt: sql`clock_timestamp() + interval '45 seconds'`,
      processPid: DEAD_CHILD_PID, processStartedAt: STARTED_AT, processHostHash: currentProcessSpaceHash(),
      runnerProfileJson: { adapterDispatch: { adapterType: f.adapterType } } }).where(eq(heartbeatRuns.id, runId));
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId, seq: 900,
      eventType: "adapter.invoke", payload: { adapterType: f.adapterType } });
    await db.update(issues).set({ executionRunId: runId, ...(f.status === "in_progress" ? { checkoutRunId: runId } : {}) })
      .where(eq(issues.id, f.issueId));
  }

  async function loseServer(runId: string) {
    const bootId = randomUUID();
    await db.update(heartbeatRuns).set({ controllerBootId: bootId, controllerProcess: { bootId, pid: DEAD_SERVER_PID,
      hostHash: currentProcessSpaceHash(), processStartedAt: STARTED_AT.toISOString() } }).where(eq(heartbeatRuns.id, runId));
  }

  async function recover() {
    for (let sweep = 0; sweep < 2; sweep += 1) {
      await heartbeatService(db).reapOrphanedRuns();
      await heartbeatService(db).reconcileStrandedAssignedIssues();
    }
  }

  const readRun = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  const readIssue = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const successorsOf = (runId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
  const holdsOf = (f: Fixture) => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
  const commentsOf = (f: Fixture) => db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
  const liveRunsOf = (f: Fixture) => db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.issueId, f.issueId),
    inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"])));

  async function onlySuccessor(runId: string) {
    const successors = await successorsOf(runId);
    expect(successors.length).toBeLessThanOrEqual(1);
    return successors[0] ?? null;
  }

  async function cutAndReturn(runId: string) {
    await loseServer(runId);
    await recover();
    expect(await readRun(runId)).toMatchObject({ status: "failed", errorCode: "process_lost" });
    return onlySuccessor(runId);
  }

  async function shutDownAndReturn(runId: string, cause: ServerShutdownCause) {
    await db.update(heartbeatRuns).set({ processPid: null, processStartedAt: null }).where(eq(heartbeatRuns.id, runId));
    await heartbeatService(db).drainRunningRunsForShutdown("SIGTERM", new Date(), [runId], cause);
    await recover();
    return onlySuccessor(runId);
  }

  async function failAndReturn(runId: string) {
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "adapter_failed", error: "The provider failed",
      finishedAt: new Date(), resultJson: { conversationContinuation: "continue_conversation_v1" } })
      .where(eq(heartbeatRuns.id, runId));
    await heartbeatService(db).scheduleBoundedRetry(runId);
    return onlySuccessor(runId);
  }

  async function startAgain(f: Fixture, scheduledRunId: string) {
    const due = new Date(Date.now() + 60 * 60_000);
    await Promise.all([1, 2].map(() => createRunDispatch(db).promoteDueScheduledRetries({ now: due, cutoff: null })));
    expect(await liveRunsOf(f)).toEqual([expect.objectContaining({ id: scheduledRunId, status: "queued" })]);
    await startWork(f, scheduledRunId);
  }

  const AT_LIMIT = { version: 1, failureRetries: 0, maxTurnContinuations: 0, serverOutages: 5 };

  const endedAsOutage = (runId: string, cause: "server_lost" | "host_lost") =>
    cause === "server_lost" ? cutAndReturn(runId) : shutDownAndReturn(runId, cause);

  async function expectBlockedByOutages(f: Fixture) {
    expect((await readIssue(f)).status).toBe("blocked");
    const notices = (await commentsOf(f)).filter(comment => comment.authorType === "system");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain("5 times in a row");
    expect((await holdsOf(f)).filter(action => action.status === "active")).toEqual([
      expect.objectContaining({ ownerType: "board", nextAction: expect.stringContaining("Find out why CorpForge") })]);
    expect(await liveRunsOf(f)).toEqual([]);
  }

  const OUTAGE_LIMIT_MESSAGE = "CorpForge stopped too many times during this task, so automatic retries ended. "
    + "Find out why CorpForge or the computer stopped, and check whether this task causes it. Then retry the task.";
  const shownFor = async (f: Fixture) => taskInterruptionPresentation(db, await readIssue(f));

  async function seeAgentAlive(runId: string) {
    await db.update(heartbeatRuns).set({ processPid: process.pid }).where(eq(heartbeatRuns.id, runId));
    const startTime = vi.spyOn(hotRestart, "readProcessStartedAt").mockResolvedValue(STARTED_AT.toISOString());
    try {
      await recover();
      expect(await readRun(runId)).toMatchObject({ status: "running" });
    } finally {
      startTime.mockRestore();
    }
  }

  async function endAgent(runId: string) {
    await db.update(heartbeatRuns).set({ processPid: DEAD_CHILD_PID, updatedAt: STARTED_AT }).where(eq(heartbeatRuns.id, runId));
    await recover();
  }

  const saveResult = (runId: string, resultJson: Record<string, unknown>) =>
    db.update(heartbeatRuns).set({ resultJson }).where(eq(heartbeatRuns.id, runId));

  const prepareOnly = async (runId: string) => {
    await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    await db.update(heartbeatRuns).set({ executionStage: "preparing", processPid: null, processStartedAt: null,
      processHostHash: null }).where(eq(heartbeatRuns.id, runId));
  };

  const outagesOf = (run: Awaited<ReturnType<typeof readRun>>) => executionRetryAccounting(run).serverOutages ?? 0;

  it.each([{ name: "a working agent", review: false }, { name: "a reviewer", review: true }])(
    "resumes $name after five outages in a row and blocks the task at the sixth", async ({ review }) => {
      const f = await seed({ review });
      const before = await readIssue(f);
      let runId = f.runId;
      for (let outage = 1; outage <= 5; outage += 1) {
        const successor = await cutAndReturn(runId);
        expect(successor, `outage ${outage}`).toMatchObject({ status: "scheduled_retry", agentId: f.agentId,
          scheduledRetryReason: "server_outage", scheduledRetryAttempt: outage });
        expect(executionFailureRetryCount(successor!)).toBe(0);
        const task = await readIssue(f);
        expect(task.status).toBe(f.status);
        expect(task.executionState).toEqual(before.executionState);
        await startAgain(f, successor!.id);
        runId = successor!.id;
      }
      expect(await cutAndReturn(runId)).toBeNull();
      expect((await readIssue(f)).status).toBe("blocked");
      const notices = (await commentsOf(f)).filter(comment => comment.authorType === "system");
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body).toContain("stopped suddenly");
      expect(notices[0]!.body).toContain("5 times in a row");
      expect(await liveRunsOf(f)).toEqual([]);
    }, 120_000);

  it("keeps one counter each for outages, failures and requested shutdowns", async () => {
    const f = await seed();
    let runId = f.runId;
    const next = async (successor: Awaited<ReturnType<typeof readRun>> | null, failures: number, outages: number) => {
      expect(successor).not.toBeNull();
      expect({ failures: executionFailureRetryCount(successor!), outages: outagesOf(successor!) }).toEqual({ failures, outages });
      await startAgain(f, successor!.id);
      runId = successor!.id;
    };
    await next(await cutAndReturn(runId), 0, 1);
    await next(await failAndReturn(runId), 1, 1);
    await next(await shutDownAndReturn(runId, "requested"), 1, 1);
    await next(await cutAndReturn(runId), 1, 2);
    await next(await failAndReturn(runId), 2, 2);
    await next(await cutAndReturn(runId), 2, 3);
    await next(await shutDownAndReturn(runId, "requested"), 2, 3);
    await next(await cutAndReturn(runId), 2, 4);
    await next(await cutAndReturn(runId), 2, 5);
    expect(await failAndReturn(runId)).toBeNull();
    await recover();
    expect((await readIssue(f)).status).toBe("blocked");
    expect((await commentsOf(f)).map(comment => comment.body).join()).not.toContain("stopped suddenly");
  }, 120_000);

  it("counts one outage for each task that a requested shutdown did not reach", async () => {
    const saved = await seed();
    const cut = await addTask(saved);
    await db.update(heartbeatRuns).set({ processPid: null, processStartedAt: null }).where(eq(heartbeatRuns.id, saved.runId));
    await heartbeatService(db).drainRunningRunsForShutdown("SIGTERM", new Date(), [saved.runId], "requested");
    const cutSuccessor = await cutAndReturn(cut.runId);
    expect(await onlySuccessor(saved.runId)).toMatchObject({ scheduledRetryReason: "requested_shutdown" });
    expect(cutSuccessor).toMatchObject({ scheduledRetryReason: "server_outage", scheduledRetryAttempt: 1 });
    expect(executionFailureRetryCount(cutSuccessor!)).toBe(0);
  }, 60_000);

  it("counts an outage when the desktop application was lost and the server had time to drain", async () => {
    const f = await seed({ failures: 2 });
    const successor = await shutDownAndReturn(f.runId, "host_lost");
    expect(successor).toMatchObject({ scheduledRetryReason: "server_outage", scheduledRetryAttempt: 1 });
    expect(executionFailureRetryCount(successor!)).toBe(2);
  }, 60_000);

  it("frees every slot of an agent and resumes each of its tasks once", async () => {
    const first = await seed();
    const tasks = [first, await addTask(first), await addTask(first)];
    for (const task of tasks) await loseServer(task.runId);
    await Promise.all([heartbeatService(db).reapOrphanedRuns(), heartbeatService(db).reapOrphanedRuns()]);
    await recover();
    for (const task of tasks) {
      expect(await liveRunsOf(task)).toEqual([expect.objectContaining({ retryOfRunId: task.runId, status: "scheduled_retry" })]);
    }
  }, 60_000);

  it("charges a process that dies while its server keeps running", async () => {
    const f = await seed();
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(heartbeatRuns.id, f.runId));
    await recover();
    expect(await onlySuccessor(f.runId)).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
  }, 60_000);

  it("charges a process that outlived its server and then died while the next server ran", async () => {
    const f = await seed();
    await loseServer(f.runId);
    await db.update(heartbeatRuns).set({ processPid: process.pid }).where(eq(heartbeatRuns.id, f.runId));
    const startTime = vi.spyOn(hotRestart, "readProcessStartedAt").mockResolvedValue(STARTED_AT.toISOString());
    try {
      await recover();
      expect(await readRun(f.runId)).toMatchObject({ status: "running", errorCode: "process_detached" });
    } finally {
      startTime.mockRestore();
    }
    await db.update(heartbeatRuns).set({ processPid: DEAD_CHILD_PID, updatedAt: STARTED_AT }).where(eq(heartbeatRuns.id, f.runId));
    await recover();
    expect(await onlySuccessor(f.runId)).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
  }, 60_000);

  it.each([
    { name: "its own process id", newServerPid: process.pid },
    { name: "another process id", newServerPid: DEAD_SERVER_PID + 4 },
  ])("charges a run adopted in a hot restart by a server with $name", async ({ newServerPid }) => {
    const f = await seed();
    await loseServer(f.runId);
    await saveResult(f.runId, { hotRestart: { adopted: true, adoptedAt: STARTED_AT.toISOString(), newServerPid } });
    await seeAgentAlive(f.runId);
    await endAgent(f.runId);
    expect(await onlySuccessor(f.runId)).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
  }, 60_000);

  it("charges a process that an intermediate server saw alive before a third server started", async () => {
    const f = await seed();
    await loseServer(f.runId);
    await seeAgentAlive(f.runId);
    const { resultJson } = await readRun(f.runId);
    expect(resultJson).toMatchObject({ processSurvivedToServerBootId: controllerLease.legacyControllerBootId });
    await saveResult(f.runId, { ...resultJson, processSurvivedToServerBootId: randomUUID() });
    await endAgent(f.runId);
    expect(await onlySuccessor(f.runId)).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
  }, 60_000);

  it("counts an outage when only the server that started the process saw it alive", async () => {
    const f = await seed();
    await loseServer(f.runId);
    const { controllerBootId } = await readRun(f.runId);
    await saveResult(f.runId, { processSurvivedToServerBootId: controllerBootId });
    await recover();
    expect(await onlySuccessor(f.runId)).toMatchObject({ scheduledRetryReason: "server_outage", scheduledRetryAttempt: 1 });
  }, 60_000);

  it.each([
    { cause: "server_lost", status: "in_progress" },
    { cause: "host_lost", status: "in_progress" },
    { cause: "server_lost", status: "in_review" },
    { cause: "host_lost", status: "in_review" },
  ] as const)("blocks a task that is $status at the sixth outage ($cause)", async ({ cause, status }) => {
    const f = await seed({ review: status === "in_review", accounting: AT_LIMIT });
    expect(await endedAsOutage(f.runId, cause)).toBeNull();
    await expectBlockedByOutages(f);
    expect(await shownFor(f)).toMatchObject({ responsibility: "system", state: "failed", canRetry: true, nextRetryAt: null,
      observedRunId: f.runId, retryWait: { reason: "server_outage_limit", message: OUTAGE_LIMIT_MESSAGE } });
  }, 60_000);

  it.each(["server_lost", "host_lost"] as const)("stops showing the outage limit when a person retries (%s)", async cause => {
    const f = await seed({ accounting: AT_LIMIT });
    await endedAsOutage(f.runId, cause);
    expect((await shownFor(f))?.retryWait?.message).toBe(OUTAGE_LIMIT_MESSAGE);
    expect(await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "responsible-user",
      actorSource: "session", observedRunId: f.runId, idempotencyKey: randomUUID() })).toMatchObject({ accepted: true, stale: false });
    const waiting = await shownFor(f);
    expect(waiting).toMatchObject({ state: "working" });
    expect(waiting?.retryWait).toBeUndefined();
  }, 60_000);

  it.each([
    { cause: "server_lost", review: false },
    { cause: "host_lost", review: false },
    { cause: "server_lost", review: true },
    { cause: "host_lost", review: true },
  ] as const)("does not show the outage limit for the next run ($cause, reviewer: $review)", async ({ cause, review }) => {
    const f = await seed({ review, accounting: AT_LIMIT });
    await endedAsOutage(f.runId, cause);
    expect((await shownFor(f))?.retryWait?.message).toBe(OUTAGE_LIMIT_MESSAGE);
    const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, scopeKind: "issue",
      issueId: f.issueId, status: "running", contextSnapshot: { issueId: f.issueId } }).returning();
    const working = await shownFor(f);
    expect(working).toMatchObject({ state: "working", observedRunId: next!.id });
    expect(working?.retryWait).toBeUndefined();
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "adapter_failed", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, next!.id));
    const failed = await shownFor(f);
    expect(failed).toMatchObject({ state: "failed", canRetry: true, observedRunId: next!.id });
    expect(failed?.retryWait).toBeUndefined();
  }, 60_000);

  it.each([false, true])("keeps the usual message for a failure after five outages (reviewer: %s)", async review => {
    const f = await seed({ review, accounting: { ...AT_LIMIT, failureRetries: 2 } });
    expect(await failAndReturn(f.runId)).toBeNull();
    await recover();
    expect((await readIssue(f)).status).toBe("blocked");
    const shown = await shownFor(f);
    expect(shown).toMatchObject({ state: "failed", canRetry: true });
    expect(shown?.retryWait).toBeUndefined();
  }, 60_000);

  it.each(["server_lost", "host_lost"] as const)("does not repair a disposition past the outage limit (%s)", async cause => {
    const recoveryActionId = randomUUID();
    const f = await seed({ accounting: AT_LIMIT, context: { retryReason: "issue_disposition_repair", recoveryActionId,
      dispositionRepairAttempt: 1, dispositionRepairFingerprint: "saved-fingerprint" } });
    await db.insert(issueRecoveryActions).values({ id: recoveryActionId, companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "deliberate_wait_without_target", status: "active", ownerType: "agent", ownerAgentId: f.agentId,
      cause: "deliberate_wait_without_target", fingerprint: "saved-fingerprint", evidence: {}, nextAction: "Repair the task.",
      wakePolicy: { type: "bounded_owner_disposition_repair", attempt: 1, maxAttempts: 5 }, attemptCount: 1, maxAttempts: 5 });
    if (cause === "server_lost") await loseServer(f.runId);
    else {
      await db.update(heartbeatRuns).set({ processPid: null, processStartedAt: null }).where(eq(heartbeatRuns.id, f.runId));
      await heartbeatService(db).drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId], cause);
    }
    await heartbeatService(db).reapOrphanedRuns();
    const enqueueWakeup = vi.fn(async () => null);
    await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId: f.companyId });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    await recover();
    expect(await successorsOf(f.runId)).toEqual([]);
    await expectBlockedByOutages(f);
  }, 60_000);

  it.each(["server_lost", "host_lost"] as const)("blocks a task whose answered card was followed by the sixth outage (%s)", async cause => {
    const f = await seed({ accounting: AT_LIMIT });
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation",
      status: "accepted", continuationPolicy: "wake_assignee", payload: { version: 1, prompt: "Continue?" },
      resolvedByUserId: "responsible-user", resolvedAt: new Date(Date.now() - 10 * 60_000) });
    expect(await endedAsOutage(f.runId, cause)).toBeNull();
    await expectBlockedByOutages(f);
  }, 60_000);

  it("leaves time for the wake of a card that a person answers after the sixth outage", async () => {
    const f = await seed({ accounting: AT_LIMIT });
    await loseServer(f.runId);
    await heartbeatService(db).reapOrphanedRuns();
    const [card] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId,
      kind: "request_confirmation", status: "accepted", continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Continue?" }, resolvedByUserId: "responsible-user", resolvedAt: new Date() }).returning();
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect((await readIssue(f)).status).toBe("in_progress");
    await db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 20 * 60_000),
      finishedAt: new Date(Date.now() - 15 * 60_000) }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(issueThreadInteractions).set({ resolvedAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(issueThreadInteractions.id, card!.id));
    await recover();
    await expectBlockedByOutages(f);
  }, 60_000);

  it.each([
    { cause: "server_lost", review: false },
    { cause: "host_lost", review: false },
    { cause: "server_lost", review: true },
    { cause: "host_lost", review: true },
  ] as const)("waits while a person keeps the agent paused at the sixth outage ($cause, reviewer: $review)", async ({ cause, review }) => {
    const f = await seed({ review, accounting: AT_LIMIT });
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"], pauseReason: "manual",
      pausedAt: new Date() }).where(eq(agents.id, f.agentId));
    expect(await endedAsOutage(f.runId, cause)).toBeNull();
    expect((await readIssue(f)).status).toBe(f.status);
    expect(await liveRunsOf(f)).toEqual([]);
    await db.update(agents).set({ status: "idle", lifecycleState: "ready", lifecycleHolds: [], pauseReason: null, pausedAt: null })
      .where(eq(agents.id, f.agentId));
    await recover();
    await expectBlockedByOutages(f);
  }, 60_000);

  it.each([false, true])("keeps the retry counts when the release queue creates the next run (reviewer: %s)", async review => {
    const f = await seed({ review, adapterType: "corpforge_runner", heartbeat: { wakeOnDemand: false, maxConcurrentRuns: 1 },
      accounting: { version: 1, failureRetries: 1, maxTurnContinuations: 0, interruptedPreparations: 2, serverOutages: 3 },
      ...(review ? { context: { wakeReason: "execution_review_requested" } } : {}) });
    await addTask(f);
    await prepareOnly(f.runId);
    await loseServer(f.runId);
    await heartbeatService(db).reapOrphanedRuns();
    const successor = await onlySuccessor(f.runId);
    expect(successor?.contextSnapshot).toMatchObject({
      retryReason: review ? "execution_review_participant_recovery" : "issue_continuation_needed",
      executionRetryAccounting: { version: 1, failureRetries: 1, interruptedPreparations: 2, serverOutages: 4 } });
  }, 60_000);

  it("charges a lost run whose server cannot be proven gone", async () => {
    const f = await seed();
    await db.update(heartbeatRuns).set({ controllerBootId: randomUUID(), controllerProcess: null,
      controllerLeaseExpiresAt: sql`clock_timestamp() - interval '1 second'` }).where(eq(heartbeatRuns.id, f.runId));
    await recover();
    expect(await onlySuccessor(f.runId)).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
  }, 60_000);

  it.each(["claude_local", "corpforge_runner"])(
    "bounds outages during the preparation of %s and keeps two earlier failures", async adapterType => {
      const f = await seed({ adapterType, failures: 2 });
      let runId = f.runId;
      for (let outage = 1; outage <= 5; outage += 1) {
        await prepareOnly(runId);
        const successor = await cutAndReturn(runId);
        expect(successor, `outage ${outage}`).toMatchObject({ status: "scheduled_retry",
          scheduledRetryReason: adapterType === "corpforge_runner" ? "interrupted_preparation" : "server_outage" });
        expect(executionFailureRetryCount(successor!)).toBe(2);
        expect(outagesOf(successor!)).toBe(outage);
        await startAgain(f, successor!.id);
        runId = successor!.id;
      }
      await prepareOnly(runId);
      expect(await cutAndReturn(runId)).toBeNull();
      expect((await readIssue(f)).status).toBe("blocked");
    }, 120_000);

  it("keeps manual review for a run whose actions may have happened", async () => {
    const f = await seed({ adapterType: "process" });
    expect(await cutAndReturn(f.runId)).toBeNull();
    expect(await holdsOf(f)).toEqual([
      expect.objectContaining({ cause: "legacy_execution_requires_reconciliation", ownerType: "board" }),
    ]);
  }, 60_000);

  it.each([false, true])("keeps manual review for a dispatched run at the sixth outage (reviewer: %s)", async review => {
    const f = await seed({ review, adapterType: "process", accounting: AT_LIMIT });
    expect(await cutAndReturn(f.runId)).toBeNull();
    expect(await holdsOf(f)).toEqual([
      expect.objectContaining({ cause: "legacy_execution_requires_reconciliation", ownerType: "board" }),
    ]);
    expect((await shownFor(f))?.retryWait).toBeUndefined();
  }, 60_000);

  it.each([false, true])("leaves a paused agent paused and its task unblocked (reviewer: %s)", async review => {
    const f = await seed({ review });
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"], pauseReason: "manual",
      pausedAt: new Date() }).where(eq(agents.id, f.agentId));
    if (review) await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "agent_paused", finishedAt: new Date(),
      controllerLeaseExpiresAt: null }).where(eq(heartbeatRuns.id, f.runId));
    await loseServer(f.runId);
    await recover();
    expect(await liveRunsOf(f)).toEqual([]);
    expect((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]!.status).toBe("paused");
    expect((await readIssue(f)).status).toBe(f.status);
  }, 60_000);

  it.each(["claude_local", "process"])("does not schedule work of %s again for a finished task", async adapterType => {
    const f = await seed({ adapterType });
    if (adapterType === "process") await prepareOnly(f.runId);
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issueId));
    expect(await cutAndReturn(f.runId)).toBeNull();
    expect((await readIssue(f)).status).toBe("done");
    expect(await liveRunsOf(f)).toEqual([]);
  }, 60_000);

  it("starts a wait that ended while the server was off once, and keeps a wait that did not end", async () => {
    const f = await seed();
    const later = await addTask(f);
    const wait = async (task: Fixture, reason: string, dueAt: Date) => {
      await db.update(heartbeatRuns).set({ status: "scheduled_retry", scheduledRetryAt: dueAt, scheduledRetryReason: reason,
        scheduledRetryAttempt: 1, startedAt: null, controllerBootId: null, controllerLeaseExpiresAt: null, executionStage: null,
        processPid: null, processStartedAt: null, processHostHash: null, runnerProfileJson: null }).where(eq(heartbeatRuns.id, task.runId));
      await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, task.issueId));
    };
    await wait(f, "transient_failure", new Date(Date.now() - 60 * 60_000));
    await wait(later, "transient_failure", new Date(Date.now() + 60 * 60_000));
    await recover();
    const now = new Date();
    await Promise.all([1, 2].map(() => createRunDispatch(db).promoteDueScheduledRetries({ now, cutoff: null })));
    expect(await liveRunsOf(f)).toEqual([expect.objectContaining({ id: f.runId, status: "queued" })]);
    expect(await liveRunsOf(later)).toEqual([expect.objectContaining({ id: later.runId, status: "scheduled_retry" })]);
  }, 60_000);

  it("continues a retry chain that the previous release saved without an outage count", async () => {
    const f = await seed({ accounting: { version: 1, failureRetries: 1, maxTurnContinuations: 0 } });
    const successor = await cutAndReturn(f.runId);
    expect({ failures: executionFailureRetryCount(successor!), outages: outagesOf(successor!) }).toEqual({ failures: 1, outages: 1 });
  }, 60_000);

  it("charges a lost process that the previous release saved without its cause", async () => {
    const f = await seed();
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "process_lost", finishedAt: new Date(),
      controllerLeaseExpiresAt: null, resultJson: { conversationContinuation: "continue_conversation_v1" } })
      .where(eq(heartbeatRuns.id, f.runId));
    await recover();
    expect(await onlySuccessor(f.runId)).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
  }, 60_000);

  const pauseByPerson = (f: Fixture) => db.update(agents).set({ status: "paused", lifecycleState: "paused",
    lifecycleHolds: ["manual"], pauseReason: "manual", pausedAt: new Date() }).where(eq(agents.id, f.agentId));
  const resumeByPerson = (f: Fixture) => db.update(agents).set({ status: "idle", lifecycleState: "ready", lifecycleHolds: [],
    pauseReason: null, pausedAt: null }).where(eq(agents.id, f.agentId));
  const countsOf = (run: Awaited<ReturnType<typeof readRun>>) =>
    ({ failures: executionFailureRetryCount(run), outages: outagesOf(run) });

  async function stopWaitingRun(f: Fixture, runId: string) {
    await pauseByPerson(f);
    await heartbeatService(db).cancelActiveForAgent(f.agentId);
    expect(await readRun(runId)).toMatchObject({ status: "cancelled", startedAt: null });
    await recover();
    expect((await readIssue(f)).status).toBe(f.status);
    expect(await liveRunsOf(f)).toEqual([]);
  }

  it.each([
    { cause: "server_lost", review: false },
    { cause: "host_lost", review: false },
    { cause: "server_lost", review: true },
    { cause: "host_lost", review: true },
  ] as const)("keeps both counts when a person pauses and resumes the wait after an outage, up to the limit ($cause, reviewer: $review)",
    async ({ cause, review }) => {
      const f = await seed({ review, accounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0, serverOutages: 3 } });
      let runId = f.runId;
      for (const outages of [4, 5]) {
        const wait = await endedAsOutage(runId, cause);
        expect(wait).toMatchObject({ scheduledRetryReason: "server_outage", scheduledRetryAttempt: outages });
        runId = wait!.id;
        for (let round = 0; round < 2; round += 1) {
          await stopWaitingRun(f, runId);
          await resumeByPerson(f);
          await recover();
          const resumed = await onlySuccessor(runId);
          expect(resumed).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "agent_pause_lifted", agentId: f.agentId });
          expect(countsOf(resumed!)).toEqual({ failures: 2, outages });
          runId = resumed!.id;
        }
        await startAgain(f, runId);
      }
      expect(await endedAsOutage(runId, cause)).toBeNull();
      await expectBlockedByOutages(f);
    }, 180_000);

  it.each([
    { cause: "server_lost", review: false },
    { cause: "host_lost", review: false },
    { cause: "server_lost", review: true },
    { cause: "host_lost", review: true },
  ] as const)("counts an outage that occurs while the agent is paused, and continues after the resume ($cause, reviewer: $review)",
    async ({ cause, review }) => {
      const f = await seed({ review, accounting: { version: 1, failureRetries: 1, maxTurnContinuations: 0, serverOutages: 3 } });
      await pauseByPerson(f);
      expect(await endedAsOutage(f.runId, cause)).toBeNull();
      expect((await readIssue(f)).status).toBe(f.status);
      await resumeByPerson(f);
      await recover();
      const resumed = await onlySuccessor(f.runId);
      expect(resumed).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "server_outage", scheduledRetryAttempt: 4 });
      expect(countsOf(resumed!)).toEqual({ failures: 1, outages: 4 });
    }, 60_000);

  it.each([
    { cause: "server_lost", review: false },
    { cause: "host_lost", review: false },
    { cause: "server_lost", review: true },
    { cause: "host_lost", review: true },
  ] as const)("blocks after the resume when a resumed run reaches the sixth outage during a second pause ($cause, reviewer: $review)",
    async ({ cause, review }) => {
      const f = await seed({ review, accounting: { ...AT_LIMIT, serverOutages: 4 } });
      const wait = await endedAsOutage(f.runId, cause);
      await stopWaitingRun(f, wait!.id);
      await resumeByPerson(f);
      await recover();
      const resumed = await onlySuccessor(wait!.id);
      expect(resumed).toMatchObject({ scheduledRetryReason: "agent_pause_lifted" });
      await startAgain(f, resumed!.id);
      await pauseByPerson(f);
      expect(await endedAsOutage(resumed!.id, cause)).toBeNull();
      expect((await readIssue(f)).status).toBe(f.status);
      expect(await holdsOf(f)).toEqual([]);
      await resumeByPerson(f);
      await recover();
      expect(await successorsOf(resumed!.id)).toEqual([]);
      await expectBlockedByOutages(f);
      expect((await shownFor(f))?.retryWait?.message).toBe(OUTAGE_LIMIT_MESSAGE);
    }, 120_000);

  async function handOverToReviewer(f: Fixture) {
    const [reviewer] = await db.insert(agents).values({ companyId: f.companyId, name: "Reviewer", role: "engineer", status: "idle",
      adapterType: f.adapterType, adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
    await db.update(issues).set({ status: "in_review", executionState: { status: "pending", currentStageId: randomUUID(),
      currentStageIndex: 0, currentStageType: "review", currentParticipant: { type: "agent", agentId: reviewer!.id, userId: null },
      returnAssignee: { type: "agent", agentId: f.agentId, userId: null }, reviewRequest: null, completedStageIds: [],
      lastDecisionId: null, lastDecisionOutcome: null } }).where(eq(issues.id, f.issueId));
    return { ...f, status: "in_review", agentId: reviewer!.id };
  }
  const reviewStartOf = (f: Fixture) => recoveryService(db, { enqueueWakeup: async () => null })
    .readPendingReviewStart({ companyId: f.companyId, issueId: f.issueId });
  const runsOf = (f: Fixture) => db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.issueId, f.issueId),
    eq(heartbeatRuns.agentId, f.agentId)));

  it.each([
    { cause: "server_lost", paused: false, lateRun: false },
    { cause: "host_lost", paused: false, lateRun: false },
    { cause: "server_lost", paused: true, lateRun: false },
    { cause: "host_lost", paused: true, lateRun: false },
    { cause: "server_lost", paused: false, lateRun: true },
  ] as const)("does not start a first review of a task at the outage limit ($cause, reviewer paused: $paused, late worker run: $lateRun)",
    async ({ cause, paused, lateRun }) => {
      const worker = await seed({ accounting: AT_LIMIT });
      const f = await handOverToReviewer(worker);
      await pauseByPerson(f);
      expect(await endedAsOutage(worker.runId, cause)).toBeNull();
      expect((await readIssue(f)).status).toBe("in_review");
      expect(await holdsOf(f)).toEqual([]);
      if (lateRun) await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: worker.agentId, scopeKind: "issue",
        issueId: f.issueId, status: "cancelled", errorCode: "issue_reassigned", finishedAt: new Date(),
        contextSnapshot: { issueId: f.issueId } });
      if (paused) await recover();
      await resumeByPerson(f);
      expect(await reviewStartOf(f)).toBe("failed");
      await recover();
      expect(await runsOf(f)).toEqual([]);
      await expectBlockedByOutages(f);
      expect((await shownFor(f))?.retryWait?.message).toBe(OUTAGE_LIMIT_MESSAGE);
    }, 60_000);

  it.each([
    { later: "cancelled before it started", startedAt: null, shown: true },
    { later: "cancelled after it started", startedAt: new Date(), shown: false },
  ])("shows the outage limit only until another run starts: $later", async ({ startedAt, shown }) => {
    const f = await seed({ accounting: AT_LIMIT });
    await endedAsOutage(f.runId, "server_lost");
    await expectBlockedByOutages(f);
    for (const startedFirst of [startedAt, null]) {
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, scopeKind: "issue",
        issueId: f.issueId, status: "cancelled", errorCode: "issue_reassigned", startedAt: startedFirst, finishedAt: new Date(),
        contextSnapshot: { issueId: f.issueId } });
      expect((await shownFor(f))?.retryWait?.message).toBe(shown ? OUTAGE_LIMIT_MESSAGE : undefined);
    }
  }, 60_000);

  it("does not report a failed review start while a saved review request waits at the outage limit", async () => {
    const worker = await seed({ accounting: AT_LIMIT });
    const f = await handOverToReviewer(worker);
    await pauseByPerson(f);
    await endedAsOutage(worker.runId, "server_lost");
    await resumeByPerson(f);
    expect(await reviewStartOf(f)).toBe("failed");
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
      status: "queued", payload: { issueId: f.issueId } });
    expect(await reviewStartOf(f)).toBe("waits");
  }, 60_000);

  it.each([
    { cause: "server_lost", holds: ["manual", "budget"], firstReview: false },
    { cause: "host_lost", holds: ["manual", "budget"], firstReview: false },
    { cause: "server_lost", holds: ["manual", "company_paused"], firstReview: false },
    { cause: "server_lost", holds: ["manual", "budget"], firstReview: true },
  ] as const)("blocks at the sixth outage when the reviewer is paused by $holds ($cause, first review: $firstReview)",
    async ({ cause, holds, firstReview }) => {
      const source = await seed({ review: !firstReview, accounting: AT_LIMIT });
      const f = firstReview ? await handOverToReviewer(source) : source;
      await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: [...holds],
        pauseReason: "manual", pausedAt: new Date() }).where(eq(agents.id, f.agentId));
      expect(await endedAsOutage(source.runId, cause)).toBeNull();
      await expectBlockedByOutages(f);
    }, 60_000);

  const ANSWERED_CARD = { mutation: "interaction", interactionId: randomUUID(), interactionKind: "ask_user_questions",
    interactionStatus: "answered", continuationPolicy: "wake_assignee", wakeReason: "issue_commented" };

  async function expectKeepsAnswer(run: Awaited<ReturnType<typeof readRun>> | null, retryReason: string) {
    const { wakeReason: _, ...answer } = ANSWERED_CARD;
    expect(run).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: retryReason, contextSnapshot: answer });
    expect(isResolvedInteractionContinuationWakeContext(run!.contextSnapshot)).toBe(true);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, run!.wakeupRequestId!));
    expect(wake!.payload).toMatchObject({ ...answer, retryReason });
  }

  it.each(["server_lost", "host_lost"] as const)("keeps the answer to a card through outages and a pause (%s)", async cause => {
    const f = await seed({ context: ANSWERED_CARD });
    const first = await endedAsOutage(f.runId, cause);
    await expectKeepsAnswer(first, "server_outage");
    await startAgain(f, first!.id);
    const second = await endedAsOutage(first!.id, cause);
    await expectKeepsAnswer(second, "server_outage");
    await stopWaitingRun(f, second!.id);
    await resumeByPerson(f);
    await recover();
    await expectKeepsAnswer(await onlySuccessor(second!.id), "agent_pause_lifted");
  }, 120_000);

  it("keeps the answer to a card when a person pauses and resumes the wait after the first outage", async () => {
    const f = await seed({ context: ANSWERED_CARD });
    const wait = await cutAndReturn(f.runId);
    await stopWaitingRun(f, wait!.id);
    await resumeByPerson(f);
    await recover();
    await expectKeepsAnswer(await onlySuccessor(wait!.id), "agent_pause_lifted");
  }, 60_000);

  it("does not continue an answered card after an outage when a person blocked the task", async () => {
    const f = await seed({ context: ANSWERED_CARD });
    const wait = await cutAndReturn(f.runId);
    await createRunDispatch(db).promoteDueScheduledRetries({ now: new Date(Date.now() + 60 * 60_000), cutoff: null });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, f.issueId));
    expect(await createRunDispatch(db).cancelStaleQueuedRun({ runId: wait!.id, companyId: f.companyId, expectedStatus: "queued" }))
      .toMatchObject({ outcome: "cancelled" });
    expect(await readRun(wait!.id)).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect((await readIssue(f)).status).toBe("blocked");
  }, 60_000);

  it("charges a process that another sweep saw alive just before this sweep ended its run", async () => {
    const f = await seed();
    await loseServer(f.runId);
    const original = controllerLease.revokeExpiredLegacyControllerWithState;
    const revoke = vi.spyOn(controllerLease, "revokeExpiredLegacyControllerWithState").mockImplementationOnce(async (...args) => {
      const state = await original(...args);
      await saveResult(f.runId, { processSurvivedToServerBootId: controllerLease.legacyControllerBootId });
      return state;
    });
    try {
      await heartbeatService(db).reapOrphanedRuns();
      expect(revoke).toHaveBeenCalled();
    } finally {
      revoke.mockRestore();
    }
    expect((await readRun(f.runId)).resultJson).toMatchObject({
      processSurvivedToServerBootId: controllerLease.legacyControllerBootId });
    await db.update(heartbeatRuns).set({ controllerLeaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(heartbeatRuns.id, f.runId));
    await recover();
    expect(await onlySuccessor(f.runId)).toMatchObject({ scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 });
  }, 60_000);

  it("starts a first review when the worker had fewer outages than the limit", async () => {
    const worker = await seed({ accounting: { ...AT_LIMIT, serverOutages: 4 } });
    const f = await handOverToReviewer(worker);
    await pauseByPerson(f);
    await endedAsOutage(worker.runId, "server_lost");
    await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "issue_reassigned", finishedAt: new Date() })
      .where(and(eq(heartbeatRuns.issueId, f.issueId), eq(heartbeatRuns.status, "scheduled_retry")));
    await resumeByPerson(f);
    expect(await reviewStartOf(f)).toBe("starts");
    await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(await runsOf(f)).toHaveLength(1);
    expect((await readIssue(f)).status).toBe("in_review");
  }, 60_000);
});
