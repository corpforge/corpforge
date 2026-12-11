import { and, eq } from "drizzle-orm";
import { issues, type Db } from "@corpforge/db";
import type { heartbeatService } from "../../heartbeat.js";
import { issueService } from "../../issues.js";
import type { LocalBrowserHandoverClosed, LocalBrowserOwner, LocalBrowserProfileFree } from "./sessions.js";

type Heartbeat = Pick<ReturnType<typeof heartbeatService>, "wakeup">;

/** Statuses in which the agent is still waiting on the person. */
const HANDOVER_WAITING_STATUSES = ["in_progress", "in_review"];
/** Statuses in which an agent that met a busy browser may still be waiting for it. */
const BROWSER_WAITING_STATUSES = ["todo", "in_progress", "in_review", "blocked"];

function closedComment(closed: LocalBrowserHandoverClosed): string {
  const page = closed.url ? ` The page was ${closed.url}.` : "";
  return closed.reason === "timed_out"
    ? `The browser window handed to a person closed automatically after 30 minutes.${page} Check whether they finished before you continue.`
    : `The person closed the browser window you handed over.${page} Continue the task.`;
}

function freeComment(free: LocalBrowserProfileFree): string {
  return free.site
    ? `${free.site} is free in the saved browser profile now. Continue the task; another run may take it first, and then you are told again.`
    : "The saved browser profile is free now. Continue the task; another run may take it first, and then you are told again.";
}

/**
 * Comments on the agent's task and wakes the agent, but only while that agent
 * still holds the task in one of `statuses`. A task the agent already
 * finished, or that someone reassigned, is left alone.
 */
async function commentAndWake(db: Db, heartbeat: Heartbeat, input: {
  owner: LocalBrowserOwner; body: string; statuses: string[]; idempotencyKey: string; source: string;
}) {
  const { owner } = input;
  if (!owner.issueId) return;
  const [issue] = await db.select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
    .from(issues)
    .where(and(eq(issues.id, owner.issueId), eq(issues.companyId, owner.companyId)));
  if (!issue || issue.assigneeAgentId !== owner.agentId || !input.statuses.includes(issue.status)) return;
  const comment = await issueService(db).addComment(issue.id, input.body, {}, { authorType: "system" });
  await heartbeat.wakeup(owner.agentId, {
    source: "automation",
    triggerDetail: "system",
    reason: "issue_commented",
    payload: { issueId: issue.id, commentId: comment.id, mutation: "comment" },
    idempotencyKey: input.idempotencyKey,
    requestedByActorType: "system",
    requestedByActorId: "local-browser",
    contextSnapshot: {
      issueId: issue.id,
      taskId: issue.id,
      commentId: comment.id,
      wakeCommentId: comment.id,
      mutation: "comment",
      wakeReason: "issue_commented",
      source: input.source,
    },
    issueStateGuard: { statuses: input.statuses, assigneeAgentId: owner.agentId },
  });
}

/**
 * When a handed-over window closes, tells the task and wakes its agent, but
 * only while that agent still holds the task and is waiting on it. A task the
 * agent already finished (it only left a page open to read) is left alone.
 */
export async function wakeAfterLocalBrowserHandover(db: Db, heartbeat: Heartbeat, closed: LocalBrowserHandoverClosed) {
  await commentAndWake(db, heartbeat, {
    owner: closed.owner, body: closedComment(closed), statuses: HANDOVER_WAITING_STATUSES,
    idempotencyKey: `local-browser-handover:${closed.owner.runId}`, source: "local_browser.handover_closed",
  });
}

/**
 * When a saved profile or exclusive site that a run found busy is free, tells
 * the run's task and wakes its agent, once per run and lock.
 */
export async function wakeWhenLocalBrowserFree(db: Db, heartbeat: Heartbeat, free: LocalBrowserProfileFree) {
  await commentAndWake(db, heartbeat, {
    owner: free.owner, body: freeComment(free), statuses: BROWSER_WAITING_STATUSES,
    idempotencyKey: `local-browser-free:${free.owner.runId}:${free.site ?? "*"}`, source: "local_browser.profile_free",
  });
}
