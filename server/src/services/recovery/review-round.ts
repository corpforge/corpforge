import { and, eq, gte, or } from "drizzle-orm";
import { issueExecutionDecisions, issueThreadInteractions, type Db } from "@corpforge/db";
import { activeIssueInteractionCondition } from "../issue-question-context.js";

export async function hasDeliveredReviewDecision(db: Db, input: {
  companyId: string;
  issueId: string;
  run: { id: string; agentId: string; createdAt: Date };
}): Promise<boolean> {
  const [decision] = await db.select({ id: issueExecutionDecisions.id }).from(issueExecutionDecisions).where(and(
    eq(issueExecutionDecisions.companyId, input.companyId),
    eq(issueExecutionDecisions.issueId, input.issueId),
    eq(issueExecutionDecisions.actorAgentId, input.run.agentId),
    or(eq(issueExecutionDecisions.createdByRunId, input.run.id), gte(issueExecutionDecisions.createdAt, input.run.createdAt)),
  )).limit(1);
  return Boolean(decision);
}

export async function hasPendingIssueCard(db: Db, input: { companyId: string; issueId: string }): Promise<boolean> {
  const [card] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, input.companyId),
    eq(issueThreadInteractions.issueId, input.issueId),
    eq(issueThreadInteractions.status, "pending"),
    activeIssueInteractionCondition(),
  )).limit(1);
  return Boolean(card);
}
