import { and, eq } from "drizzle-orm";
import { issues, type Db } from "@corpforge/db";
import type { heartbeatService } from "../../heartbeat.js";
import { issueService } from "../../issues.js";
import type { LocalBrowserHandoverClosed } from "./sessions.js";

type Heartbeat = Pick<ReturnType<typeof heartbeatService>, "wakeup">;

/** Statuses in which the agent is still waiting on the person. */
const WAITING_STATUSES = ["in_progress", "in_review"];

function closedComment(closed: LocalBrowserHandoverClosed): string {
  const page = closed.url ? ` The page was ${closed.url}.` : "";
  return closed.reason === "timed_out"
    ? `The browser window handed to a person closed automatically after 30 minutes.${page} Check whether they finished before you continue.`
    : `The person closed the browser window you handed over.${page} Continue the task.`;
}

/**
 * When a handed-over window closes, tells the task and wakes its agent, but
 * only while that agent still holds the task and is waiting on it. A task the
 * agent already finished (it only left a page open to read) is left alone.
 */
export async function wakeAfterLocalBrowserHandover(db: Db, heartbeat: Heartbeat, closed: LocalBrowserHandoverClosed) {
  const { owner } = closed;
  if (!owner.issueId) return;
  const [issue] = await db.select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
    .from(issues)
    .where(and(eq(issues.id, owner.issueId), eq(issues.companyId, owner.companyId)));
  if (!issue || issue.assigneeAgentId !== owner.agentId || !WAITING_STATUSES.includes(issue.status)) return;
  const comment = await issueService(db).addComment(issue.id, closedComment(closed), {}, { authorType: "system" });
  await heartbeat.wakeup(owner.agentId, {
    source: "automation",
    triggerDetail: "system",
    reason: "issue_commented",
    payload: { issueId: issue.id, commentId: comment.id, mutation: "comment" },
    idempotencyKey: `local-browser-handover:${owner.runId}`,
    requestedByActorType: "system",
    requestedByActorId: "local-browser",
    contextSnapshot: {
      issueId: issue.id,
      taskId: issue.id,
      commentId: comment.id,
      wakeCommentId: comment.id,
      mutation: "comment",
      wakeReason: "issue_commented",
      source: "local_browser.handover_closed",
    },
    issueStateGuard: { statuses: WAITING_STATUSES, assigneeAgentId: owner.agentId },
  });
}
