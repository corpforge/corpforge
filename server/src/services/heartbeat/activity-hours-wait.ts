import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@corpforge/db";
import { activityLog, agents, agentWakeupRequests, companies, heartbeatRuns } from "@corpforge/db";
import {
  activityHoursStaggerMs,
  isWithinActivityHours,
  nextActivityHoursStart,
  parseCompanyActivitySchedule,
  type ActivityHoursStartResult,
  type CompanyActivitySchedule,
} from "@corpforge/shared";
import { logger } from "../../middleware/logger.js";
import {
  AI_CONNECTION_BUSY_RETRY_REASON,
  AI_CONNECTION_POOL_WAIT_RETRY_REASON,
  WORKSPACE_BUSY_RETRY_REASON,
  type PostCommitEffect,
  type ReadRequestedStart,
  type RetryStartObstacle,
  type RunDispatch,
} from "../../modules/run-dispatch/index.js";
import { parseObject } from "../../adapters/utils.js";
import { logActivity } from "../activity-log.js";
import { createHeartbeatTimerPolicy } from "./timer-policy.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

export const ACTIVITY_HOURS_WAIT_ERROR_CODE = "activity_hours_wait";
const START_REQUESTED_ACTION = "issue.activity_hours_start_requested";
export const ACTIVITY_HOURS_RETRY_WAKE_REASON = "activity_hours_retry";

export const ACTIVITY_HOURS_START_KEY = "activityHoursStart";

const START_KEEPING_RETRY_REASONS = [WORKSPACE_BUSY_RETRY_REASON, AI_CONNECTION_BUSY_RETRY_REASON];

interface ActivityHoursStart {
  runId: string;
  requestedByUserId: string;
  requestedAt: string;
  waitUntil: string;
}

export interface ActivityHoursWaitTarget {
  runId: string;
  agentId: string;
  scheduledRetryAt: Date | null;
  started: boolean;
  startsAfterCleanup: boolean;
}

function readActivityHoursStart(payload: unknown, runId: string): ActivityHoursStart | null {
  const start = parseObject(parseObject(payload)[ACTIVITY_HOURS_START_KEY]);
  return start.runId === runId && typeof start.requestedByUserId === "string"
    && typeof start.requestedAt === "string" && typeof start.waitUntil === "string"
    ? { runId, requestedByUserId: start.requestedByUserId, requestedAt: start.requestedAt, waitUntil: start.waitUntil }
    : null;
}

function isStartInForce(start: ActivityHoursStart, now: Date): boolean {
  return Date.parse(start.waitUntil) > now.getTime();
}

export async function carryActivityHoursStart(
  db: Pick<Db, "select">,
  input: { run: HeartbeatRun; successorRunId: string; retryReason: string },
): Promise<Record<string, unknown>> {
  const { run, successorRunId, retryReason } = input;
  if (!run.wakeupRequestId || !START_KEEPING_RETRY_REASONS.includes(retryReason)) return {};
  const [wake] = await db.select({ payload: agentWakeupRequests.payload }).from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, run.companyId)));
  const start = readActivityHoursStart(wake?.payload, run.id);
  return start ? { [ACTIVITY_HOURS_START_KEY]: { ...start, runId: successorRunId } } : {};
}

export function describeActivityHoursWait(scheduledRetryAt: Date | string | null): string {
  return scheduledRetryAt
    ? `Waiting for the company's activity hours. Work starts at ${new Date(scheduledRetryAt).toISOString()}.`
    : "Waiting for the company's activity hours.";
}

const START_OBSTACLES: Record<string, string> = {
  budget_blocked: "a budget limit stops this work",
  daily_cap: "the agent reached its daily limit",
  heartbeat_wake_on_demand_disabled: "the agent does not accept on-demand work",
  issue_paused: "the task is paused",
  issue_dependencies_blocked: "the task waits for other tasks that block it",
  issue_blocked: "the task is blocked",
  issue_waiting_for_response: "the task waits for an answer",
  issue_reassigned: "the task is assigned to someone else now",
  issue_review_participant_changed: "the task waits for a different reviewer now",
  issue_cancelled: "the task is cancelled",
  issue_terminal_status: "the task is done",
  issue_execution_lock_changed: "another run owns the task now",
  execution_reconciliation_required: "the previous run is still being recovered",
};

function describeStartObstacle(obstacle: RetryStartObstacle): string {
  if (obstacle.errorCode === "agent_not_invokable") {
    return obstacle.details.agentStatus === "paused" ? "the agent is paused" : "the agent cannot work now";
  }
  return START_OBSTACLES[obstacle.errorCode] ?? "another control stops this work";
}

function blockedStartMessage(obstacle: RetryStartObstacle): string {
  return `The work did not start because ${describeStartObstacle(obstacle)}. It keeps waiting for the activity hours.`;
}

export const readRequestedActivityHoursStart: ReadRequestedStart = async (tx, run, now) => {
  if (!run.wakeupRequestId) return null;
  const [wake] = await tx.select({ payload: agentWakeupRequests.payload }).from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, run.companyId)));
  const start = readActivityHoursStart(wake?.payload, run.id);
  if (!start || !isStartInForce(start, now)) return null;
  const { issueId } = parseObject(run.contextSnapshot);
  return {
    scheduledRetryAt: new Date(start.waitUntil),
    requestPayloadKey: ACTIVITY_HOURS_START_KEY,
    wakeReason: ACTIVITY_HOURS_RETRY_WAKE_REASON,
    recordReturn: async (obstacle, publications) => {
      if (typeof issueId === "string") await logActivity(tx, {
        companyId: run.companyId, actorType: "user", actorId: start.requestedByUserId, action: START_REQUESTED_ACTION,
        entityType: "issue", entityId: issueId, agentId: run.agentId, runId: run.id,
        details: { outcome: "blocked", message: blockedStartMessage(obstacle), scheduledRetryAt: start.waitUntil, reason: obstacle.errorCode },
      }, publications);
    },
  };
};

export interface ActivityHoursWaitDependencies {
  setRunStatusIfRunning: (runId: string, status: "cancelled", patch: {
    error: string; errorCode: string; finishedAt: Date; resultJson: Record<string, unknown>;
  }) => Promise<{ updated: boolean; run?: HeartbeatRun | null }>;
  setWakeupStatus: (wakeupRequestId: string | null | undefined, status: "cancelled", patch: { finishedAt: Date; error: string }) => Promise<unknown>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string; stream: "system"; level: "info" | "warn"; message: string; payload: Record<string, unknown>;
  }) => Promise<unknown>;
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts: {
    now: Date; retryReason: string; wakeReason: string; maxAttempts: number; delayMs: number;
  }) => Promise<{ outcome: string }>;
  releaseIssueExecutionAndPromote: (run: HeartbeatRun) => Promise<unknown>;
  finalizeAgentStatus: (agentId: string, outcome: "cancelled") => Promise<unknown>;
  runDispatch: Pick<RunDispatch, "startWaitingRetry" | "returnQueuedRetryToWait">;
  applyRunDispatchPostCommitEffects: (effects: PostCommitEffect[]) => void;
  isActivityHoursWait: (run: HeartbeatRun) => boolean;
  /** Injectable for tests; defaults to the wall clock. */
  now?: () => Date;
}

/** Holds work that would start outside the company's activity hours. */
export function createActivityHoursWait(db: Db, deps: ActivityHoursWaitDependencies) {
  const {
    setRunStatusIfRunning, setWakeupStatus, appendRunEvent, scheduleBoundedRetryForRun,
    releaseIssueExecutionAndPromote, finalizeAgentStatus, runDispatch, applyRunDispatchPostCommitEffects,
    isActivityHoursWait,
  } = deps;
  const { getHeartbeatDailyCapBlock, parseHeartbeatPolicy } = createHeartbeatTimerPolicy(db);

  async function readSchedule(companyId: string): Promise<CompanyActivitySchedule | null> {
    const row = await db.select({ activitySchedule: companies.activitySchedule }).from(companies)
      .where(eq(companies.id, companyId)).then((rows) => rows[0] ?? null);
    return parseCompanyActivitySchedule(row?.activitySchedule);
  }

  /**
   * A person who starts work means it to start now. `defer_automatic` lets
   * every wake a person asked for through; `defer_all` only an explicit run.
   */
  async function startedByPerson(run: HeartbeatRun, schedule: CompanyActivitySchedule, now: Date): Promise<boolean> {
    if (!run.wakeupRequestId) return false;
    const wake = await db.select({
      requestedByActorType: agentWakeupRequests.requestedByActorType, payload: agentWakeupRequests.payload,
    }).from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, run.companyId)))
      .then((rows) => rows[0] ?? null);
    const start = readActivityHoursStart(wake?.payload, run.id);
    if (start && isStartInForce(start, now)) return true;
    if (wake?.requestedByActorType !== "user") return false;
    return schedule.outsideHours === "defer_automatic" || parseObject(wake.payload).manualUserWake === true;
  }

  /**
   * Before any workspace or provider work, hold a wake that falls outside the
   * company's activity hours and start it when the next window opens. A
   * recovering run and a conversation turn still start: the first already
   * holds its work, the second answers a person who is waiting. A run that is
   * already executing is never stopped here.
   */
  async function deferRunOutsideActivityHours(
    run: HeartbeatRun,
    agent: Agent,
    options: { resumingAdmittedRun: boolean; conversation: boolean },
  ): Promise<boolean> {
    if (options.resumingAdmittedRun || options.conversation) return false;
    const now = deps.now?.() ?? new Date();
    let schedule: CompanyActivitySchedule | null;
    let exempt: boolean;
    try {
      schedule = await readSchedule(run.companyId);
      if (!schedule || isWithinActivityHours(schedule, now)) return false;
      exempt = await startedByPerson(run, schedule, now);
    } catch (err) {
      // A schedule that cannot be read must not stop work.
      logger.warn({ err, runId: run.id }, "activity hours unavailable before dispatch");
      return false;
    }
    if (exempt) return false;
    const opensAt = nextActivityHoursStart(schedule, now);
    // A schedule with no reachable window would hold work forever; let it run.
    if (!opensAt) return false;

    // A timer tick only looks for work. The next tick inside a window does the
    // same, so a held tick needs no successor.
    const periodicCheck = run.invocationSource === "timer";
    const startAt = new Date(opensAt.getTime() + activityHoursStaggerMs(schedule, run.id));
    const startAtIso = startAt.toISOString();
    const message = periodicCheck
      ? `Outside the company's activity hours. The next window opens at ${opensAt.toISOString()}; this periodic check was skipped.`
      : `Outside the company's activity hours. CorpForge will start this work at ${startAtIso}.`;
    const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
      error: message, errorCode: ACTIVITY_HOURS_WAIT_ERROR_CODE, finishedAt: now,
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        activityHoursWait: {
          opensAt: opensAt.toISOString(), startAt: periodicCheck ? null : startAtIso,
          timezone: schedule.timezone, outsideHours: schedule.outsideHours, actionUrl: "/company/settings",
        },
        cancellation: {
          source: "control_plane", expected: true, initiator: { type: "system" },
          reason: "Waiting for the company's activity hours", recordedAt: now.toISOString(),
        },
        ...(periodicCheck ? {} : { retryAt: startAtIso }),
      },
    });
    if (!cancelled.updated) return true;
    const deferred = cancelled.run ?? run;
    // The cancellation is committed. From here the wake must either gain its
    // retry or release its task lock; diagnostics never decide that.
    let scheduled = false;
    try {
      // Scheduling is idempotent per source run, so one more attempt is safe.
      for (let attempt = 1; !periodicCheck && attempt <= 2 && !scheduled; attempt += 1) {
        try {
          const retry = await scheduleBoundedRetryForRun(deferred, agent, {
            now, retryReason: AI_CONNECTION_POOL_WAIT_RETRY_REASON, wakeReason: ACTIVITY_HOURS_RETRY_WAKE_REASON,
            // Waiting for a window is not a failure; each wait is one retry at the opening.
            maxAttempts: (run.scheduledRetryAttempt ?? 0) + 1,
            delayMs: Math.max(1000, startAt.getTime() - now.getTime()),
          });
          scheduled = retry.outcome === "scheduled";
          if (!scheduled) break;
        } catch (err) {
          logger.warn({ err, runId: run.id, attempt }, "failed to schedule the activity hours retry");
        }
      }
      await appendRunEvent(deferred, {
        eventType: "lifecycle", stream: "system", level: periodicCheck || scheduled ? "info" : "warn",
        message: periodicCheck
          ? "Skipped a periodic check outside the company's activity hours"
          : scheduled
            ? `Waiting for the company's activity hours; this work starts at ${startAtIso}`
            : `The company's activity hours open at ${opensAt.toISOString()}; this wake could not schedule its retry and released the task`,
        payload: { opensAt: opensAt.toISOString(), startAt: periodicCheck ? null : startAtIso, retryScheduled: scheduled },
      }).catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the activity hours wait"));
      await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: now, error: message })
        .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to settle the activity hours wakeup"));
    } finally {
      try {
        if (!scheduled) await releaseIssueExecutionAndPromote(deferred);
      } finally {
        await finalizeAgentStatus(run.agentId, "cancelled");
      }
    }
    return true;
  }

  async function findActivityHoursWait(input: {
    companyId: string; issueId: string; runId?: string;
  }): Promise<ActivityHoursWaitTarget | null> {
    const rows = await db.select({ run: heartbeatRuns, payload: agentWakeupRequests.payload }).from(heartbeatRuns)
      .leftJoin(agentWakeupRequests, and(eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId),
        eq(agentWakeupRequests.companyId, heartbeatRuns.companyId)))
      .where(and(
        eq(heartbeatRuns.companyId, input.companyId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`,
        input.runId ? eq(heartbeatRuns.id, input.runId) : inArray(heartbeatRuns.status, ["scheduled_retry", "queued", "running"]),
      ))
      .orderBy(asc(heartbeatRuns.scheduledRetryAt), asc(heartbeatRuns.createdAt));
    const targets = rows.map(({ run, payload }) => ({
      run, started: readActivityHoursStart(payload, run.id) !== null,
    }));
    const found = targets.find(({ run, started }) => !started && run.status === "scheduled_retry" && isActivityHoursWait(run))
      ?? targets.find(({ started }) => started);
    return found ? { runId: found.run.id, agentId: found.run.agentId, started: found.started,
      startsAfterCleanup: found.started && found.run.status === "scheduled_retry"
        && parseObject(found.run.resultJson?.executionWait).cause === "execution_owner_active",
      scheduledRetryAt: found.run.scheduledRetryAt } : null;
  }

  async function findDailyCapObstacle(run: { id: string; agentId: string; companyId: string }): Promise<RetryStartObstacle | null> {
    const [agent] = await db.select().from(agents).where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
    const cap = agent && await getHeartbeatDailyCapBlock(agent, parseHeartbeatPolicy(agent), {
      excludeRunId: run.id, checkRunCap: true, checkCostCap: true });
    return cap ? { reason: "The agent reached its daily limit", errorCode: "daily_cap",
      details: { cap: cap.reason, observed: cap.observed, limit: cap.limit } } : null;
  }

  async function startActivityHoursWait(input: {
    companyId: string; issueId: string; wait: ActivityHoursWaitTarget | null; userId: string;
  }): Promise<ActivityHoursStartResult> {
    const { companyId, issueId, wait } = input;
    const report = async (
      outcome: ActivityHoursStartResult["outcome"],
      message: string, scheduledRetryAt: Date | null, obstacle?: RetryStartObstacle,
    ): Promise<ActivityHoursStartResult> => {
      const runId = outcome === "not_waiting" ? null : wait?.runId ?? null;
      await logActivity(db, {
        companyId, actorType: "user", actorId: input.userId, action: START_REQUESTED_ACTION,
        entityType: "issue", entityId: issueId, agentId: wait?.agentId ?? null, runId,
        details: { outcome, message, scheduledRetryAt: scheduledRetryAt?.toISOString() ?? null,
          ...(obstacle ? { reason: obstacle.errorCode } : {}) },
      });
      return { outcome, message, runId, scheduledRetryAt: scheduledRetryAt?.toISOString() ?? null };
    };
    const alreadyStarted = () => report("already_started", "This work was already started.", null);
    const notWaiting = () => report("not_waiting", "This task does not wait for the activity hours. Nothing was started.", null);
    if (wait?.started) return alreadyStarted();
    if (!wait?.scheduledRetryAt) return notWaiting();

    const now = new Date();
    const result = await runDispatch.startWaitingRetry({
      runId: wait.runId, companyId, now, expectedScheduledRetryAt: wait.scheduledRetryAt,
      obstacle: await findDailyCapObstacle({ id: wait.runId, agentId: wait.agentId, companyId }),
      requestPayload: { [ACTIVITY_HOURS_START_KEY]: {
        runId: wait.runId, requestedByUserId: input.userId, requestedAt: now.toISOString(),
        waitUntil: wait.scheduledRetryAt.toISOString(),
      } satisfies ActivityHoursStart },
    });
    switch (result.outcome) {
      case "promoted": {
        applyRunDispatchPostCommitEffects(result.postCommitEffects);
        return report("started", "The work starts now, outside the activity hours.", null);
      }
      case "waiting_for_cleanup":
        applyRunDispatchPostCommitEffects(result.postCommitEffects);
        return report("waiting_for_cleanup", "The previous run is still closing. The work starts when it finishes, without waiting for the activity hours.", null);
      case "blocked":
        return report("blocked", blockedStartMessage(result),
          wait.scheduledRetryAt, result);
      case "not_waiting": {
        const current = await findActivityHoursWait({ companyId, issueId, runId: wait.runId });
        return current?.started ? alreadyStarted() : notWaiting();
      }
    }
  }

  async function returnBlockedStartToWait(run: HeartbeatRun): Promise<boolean> {
    const now = new Date();
    if (run.startedAt || !await readRequestedActivityHoursStart(db, run, now)) return false;
    const result = await runDispatch.returnQueuedRetryToWait({
      runId: run.id, companyId: run.companyId, now, obstacle: await findDailyCapObstacle(run),
    });
    if (result.outcome !== "returned") return false;
    applyRunDispatchPostCommitEffects(result.postCommitEffects);
    return true;
  }

  async function returnBlockedAgentStartsToWait(agentId: string): Promise<void> {
    const started = await db.select({ run: heartbeatRuns }).from(heartbeatRuns)
      .innerJoin(agentWakeupRequests, and(eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId),
        eq(agentWakeupRequests.companyId, heartbeatRuns.companyId)))
      .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "queued"),
        sql`${agentWakeupRequests.payload} ? ${ACTIVITY_HOURS_START_KEY}`));
    for (const { run } of started) await returnBlockedStartToWait(run);
  }

  async function readBlockedStartMessage(input: { companyId: string; issueId: string; runId: string }): Promise<string | null> {
    const [last] = await db.select({ details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.companyId, input.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, input.issueId),
      eq(activityLog.runId, input.runId), eq(activityLog.action, START_REQUESTED_ACTION),
      sql`${activityLog.details} ->> 'outcome' = 'blocked'`,
    )).orderBy(desc(activityLog.createdAt)).limit(1);
    const { message } = parseObject(last?.details);
    return typeof message === "string" ? message : null;
  }

  return { deferRunOutsideActivityHours, findActivityHoursWait, startActivityHoursWait, returnBlockedStartToWait, returnBlockedAgentStartsToWait, readBlockedStartMessage };
}
