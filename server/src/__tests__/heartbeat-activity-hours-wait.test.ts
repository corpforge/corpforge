import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, issueComments, issues } from "@corpforge/db";
import type { ActivityOutsideHoursMode, CompanyActivitySchedule } from "@corpforge/shared";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { agentExecutionsHaveStopped } from "../services/agent-execution-stop.js";
import { executionProjectionsForRuns } from "../services/execution-projection.js";
import { issueService } from "../services/issues.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { taskInterruptionPresentations } from "../services/task-interruption-presentation.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping activity hours wait tests: ${recoveryPostgresSupport.reason}`);

/**
 * A company with activity hours lets CorpForge start work on its own only
 * inside its windows. Work that falls outside waits for the next opening.
 */
describePostgres("heartbeat activity hours wait", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatched = new Set<string>();
  const oldHome = process.env.CORPFORGE_HOME;
  let home: string;
  // Every night 18:00–04:00 UTC. Ten in the morning is outside; the window opens at 18:00.
  const outside = new Date("2026-11-13T10:00:00.000Z");
  const opensAt = new Date("2026-11-13T18:00:00.000Z");
  const inside = new Date("2026-11-13T20:00:00.000Z");
  let clock = outside;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-activity-hours-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-activity-hours-"));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db, { activityHoursNow: () => clock });
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.add(input.runId);
        if (input.context.issueId) {
          await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        }
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.CORPFORGE_HOME; else process.env.CORPFORGE_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seed(outsideHours: ActivityOutsideHoursMode | null, now = outside) {
    clock = now;
    const companyId = randomUUID(), agentId = randomUUID(), managerAgentId = randomUUID(), issueId = randomUUID();
    const userId = `hours-user-${companyId}`;
    const activitySchedule: CompanyActivitySchedule | null = outsideHours && {
      enabled: true, timezone: "UTC", outsideHours, staggerMinutes: 10,
      windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "18:00", end: "04:00" }],
    };
    await db.insert(authUsers).values({ id: userId, name: "Hours user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Activity hours fixture", issuePrefix: `H${companyId.slice(0, 6)}`, activitySchedule });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Night agent", adapterType, status: "idle", adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 3600 } } });
    // Assigns work to the night agent in the agent assignment cases.
    await db.insert(agents).values({ id: managerAgentId, companyId, name: "Manager agent", adapterType, status: "idle", adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: false } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Work for tonight", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1 });
    return { companyId, agentId, managerAgentId, issueId, userId };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;
  const task = (f: Fixture) => ({ payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });

  async function wake(f: Fixture, options: Parameters<typeof heartbeat.wakeup>[1]) {
    const run = await heartbeat.wakeup(f.agentId, options);
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return finished;
  }

  const automatic = (f: Fixture) => wake(f, { source: "automation", triggerDetail: "system", reason: "issue_assigned", ...task(f) });
  const byPerson = (f: Fixture) => wake(f, {
    source: "automation", triggerDetail: "system", reason: "issue_commented",
    requestedByActorType: "user", requestedByActorId: f.userId, ...task(f),
  });
  const runNow = (f: Fixture) => wake(f, {
    source: "on_demand", triggerDetail: "manual", reason: "manual",
    requestedByActorType: "user", requestedByActorId: f.userId, manualUserWake: true, ...task(f),
  });

  /** The wake an issue assignment queues, as the issue routes and routines queue it. */
  async function assign(f: Fixture, actor: { type: "user" | "agent" | "system"; id: string | null }) {
    const run = await queueIssueAssignmentWakeup({
      heartbeat, issue: { id: f.issueId, assigneeAgentId: f.agentId, status: "todo" },
      reason: "issue_assigned", mutation: "create", contextSource: "issue.create",
      requestedByActorType: actor.type, requestedByActorId: actor.id, rethrowOnError: true,
    }) as { id: string } | null | undefined;
    expect(run).toBeTruthy();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(finished).toMatchObject({ invocationSource: "assignment" });
    return finished;
  }
  const byUser = (f: Fixture) => assign(f, { type: "user", id: f.userId });
  const byAgent = (f: Fixture) => assign(f, { type: "agent", id: f.managerAgentId });
  const bySchedule = (f: Fixture) => assign(f, { type: "system", id: null });

  it("holds automatic work until the next window opens and then starts it", async () => {
    const f = await seed("defer_automatic");
    const finished = await automatic(f);

    expect(dispatched.has(finished.id)).toBe(false);
    expect(finished).toMatchObject({
      status: "cancelled",
      errorCode: "activity_hours_wait",
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        activityHoursWait: { opensAt: opensAt.toISOString(), timezone: "UTC", outsideHours: "defer_automatic" },
      },
    });
    const retry = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId)))
      .find(run => run.status === "scheduled_retry");
    expect(retry).toMatchObject({ scheduledRetryReason: "ai_connection_pool_wait" });
    // The start is spread over the stagger period after the opening.
    expect(retry!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(opensAt.getTime());
    expect(retry!.scheduledRetryAt!.getTime()).toBeLessThan(opensAt.getTime() + 10 * 60_000);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
    expect(events.some(event => event.message?.includes("activity hours"))).toBe(true);
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue.status).not.toBe("blocked");
    expect((await executionProjectionsForRuns(db, f.companyId, [retry!.id])).get(retry!.id)).toMatchObject({
      label: "Waiting for activity hours", phase: "retry_scheduled",
      nextAction: expect.stringContaining(retry!.scheduledRetryAt!.toISOString()),
    });

    // Nothing is dropped: the work starts once the window is open.
    expect((await heartbeat.promoteDueScheduledRetries(new Date(opensAt.getTime() - 60_000))).runIds).not.toContain(retry!.id);
    clock = inside;
    expect((await heartbeat.promoteDueScheduledRetries(new Date(retry!.scheduledRetryAt!.getTime() + 1))).runIds).toContain(retry!.id);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(dispatched.has(retry!.id)).toBe(true);
    const [resumed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry!.id));
    expect(resumed.status).toBe("succeeded");
  }, 60_000);

  it.each([["in_progress", "issue_monitor_due"], ["todo", "issue_commented"]])("stays an activity hours wait when a %s task receives %s", async (status, reason) => {
    const f = await seed("defer_automatic");
    await automatic(f);
    const findRetry = async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId)))
      .filter(run => run.status === "scheduled_retry");
    const [before] = await findRetry();
    const [issue] = await db.update(issues).set({ status }).where(eq(issues.id, f.issueId)).returning();
    const byComment = reason === "issue_commented";
    const [comment] = byComment ? await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorUserId: f.userId, body: "One more detail" }).returning() : [];
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason,
      ...(byComment ? { requestedByActorType: "user" as const, requestedByActorId: f.userId } : {}),
      payload: { issueId: f.issueId, ...(comment ? { commentId: comment.id } : {}) },
      contextSnapshot: { issueId: f.issueId, wakeReason: reason, ...(comment ? { commentId: comment.id, wakeCommentId: comment.id } : {}) } });
    await heartbeat.drainActiveRunExecutions();
    const retries = await findRetry();
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ id: before.id, scheduledRetryAt: before.scheduledRetryAt, contextSnapshot: { wakeReason: reason } });
    expect((await executionProjectionsForRuns(db, f.companyId, [before.id])).get(before.id)).toMatchObject({
      label: "Waiting for activity hours", nextAction: expect.stringContaining(before.scheduledRetryAt!.toISOString()),
    });
    expect(await issueService(db).getCurrentScheduledRetry(f.issueId)).toMatchObject({ runId: before.id, waitKind: "activity_hours" });
    vi.useFakeTimers({ now: outside, toFake: ["Date"] });
    try {
      expect((await taskInterruptionPresentations(db, f.companyId, [issue])).get(f.issueId)).toMatchObject({
        state: "retry_scheduled", canRetry: false, nextRetryAt: before.scheduledRetryAt!.toISOString(), retryWait: { reason: "activity_hours" },
      });
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it("names its own wait when an earlier release copied the cause of an earlier hold", async () => {
    const f = await seed("defer_automatic");
    await automatic(f);
    const [retry] = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId))).filter(run => run.status === "scheduled_retry");
    await db.update(heartbeatRuns).set({ contextSnapshot: { ...retry.contextSnapshot,
      scheduledRetryHold: { retryOfRunId: randomUUID(), wakeReason: "provider_limit_retry" } } }).where(eq(heartbeatRuns.id, retry.id));
    for (const reason of ["issue_monitor_due", "issue_children_completed"]) {
      expect(await issueService(db).getCurrentScheduledRetry(f.issueId)).toMatchObject({ waitKind: "activity_hours" });
      await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason, ...task(f) });
      await heartbeat.drainActiveRunExecutions();
    }
    expect(await issueService(db).getCurrentScheduledRetry(f.issueId)).toMatchObject({ runId: retry.id, waitKind: "activity_hours" });
  }, 60_000);

  it("starts automatic work inside a window and when no schedule is set", async () => {
    expect(dispatched.has((await automatic(await seed("defer_automatic", inside))).id)).toBe(true);
    expect(dispatched.has((await automatic(await seed(null))).id)).toBe(true);
  }, 60_000);

  it("starts work a person asked for when only automatic work waits", async () => {
    const finished = await byPerson(await seed("defer_automatic"));
    expect(dispatched.has(finished.id)).toBe(true);
  }, 60_000);

  it("holds everything except an explicit run when all work waits", async () => {
    const held = await byPerson(await seed("defer_all"));
    expect(dispatched.has(held.id)).toBe(false);
    expect(held).toMatchObject({ status: "cancelled", errorCode: "activity_hours_wait" });

    const started = await runNow(await seed("defer_all"));
    expect(dispatched.has(started.id)).toBe(true);
  }, 60_000);

  it("starts an assignment a board user made when only automatic work waits", async () => {
    const finished = await byUser(await seed("defer_automatic"));
    expect(dispatched.has(finished.id)).toBe(true);
    expect(finished.errorCode).not.toBe("activity_hours_wait");
  }, 60_000);

  it("holds an assignment an agent or a scheduled routine made when only automatic work waits", async () => {
    for (const assignment of [byAgent, bySchedule]) {
      const held = await assignment(await seed("defer_automatic"));
      expect(dispatched.has(held.id)).toBe(false);
      expect(held).toMatchObject({ status: "cancelled", errorCode: "activity_hours_wait" });
    }
  }, 60_000);

  it("holds every assignment when all work waits, whoever made it", async () => {
    for (const assignment of [byUser, byAgent]) {
      const f = await seed("defer_all");
      const held = await assignment(f);
      expect(dispatched.has(held.id)).toBe(false);
      expect(held).toMatchObject({ status: "cancelled", errorCode: "activity_hours_wait" });
      const retry = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId)))
        .find(run => run.status === "scheduled_retry");
      expect(retry!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(opensAt.getTime());
    }
  }, 60_000);

  it("skips a periodic timer check without queueing a successor", async () => {
    const f = await seed("defer_automatic");
    const finished = await wake(f, { source: "timer", triggerDetail: "system", reason: "heartbeat_timer" });

    expect(dispatched.has(finished.id)).toBe(false);
    expect(finished).toMatchObject({ status: "cancelled", errorCode: "activity_hours_wait" });
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
    expect(runs.filter(run => run.status === "scheduled_retry")).toHaveLength(0);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent.status).toBe("idle");
    expect(await agentExecutionsHaveStopped(db, [f.agentId])).toBe(true);
  }, 60_000);

  const readRun = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  async function waiting(mode: ActivityOutsideHoursMode) {
    const f = await seed(mode);
    await automatic(f);
    const wait = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId)))
      .find(run => run.status === "scheduled_retry")!;
    expect(wait.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(opensAt.getTime());
    return { ...f, wait };
  }

  it("leaves the wait untouched when a retry is requested now", async () => {
    const f = await waiting("defer_automatic");
    const result = await heartbeat.retryScheduledRetryNow({ issueId: f.issueId, actor: { actorType: "user", actorId: f.userId } });
    await heartbeat.drainActiveRunExecutions();
    expect(result).toMatchObject({ outcome: "waiting", scheduledRetry: { runId: f.wait.id, waitKind: "activity_hours" } });
    expect(result.message).toContain(f.wait.scheduledRetryAt!.toISOString());
    expect(await readRun(f.wait.id)).toEqual(f.wait);
  }, 60_000);

  it("keeps the wait when a retry is requested now for a paused agent", async () => {
    const f = await waiting("defer_automatic");
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    expect(await heartbeat.retryScheduledRetryNow({ issueId: f.issueId, actor: { actorType: "user", actorId: f.userId } }))
      .toMatchObject({ outcome: "waiting" });
    expect(await readRun(f.wait.id)).toEqual(f.wait);
  }, 60_000);
});
