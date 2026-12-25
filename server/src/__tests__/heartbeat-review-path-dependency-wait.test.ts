import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueRecoveryActions, issueRelations, issues } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { attentionService } from "../services/attention.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;

describePostgres("review-path repair of a task that waits for its blockers", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatched: string[] = [];
  const onExecute = new Map<string, () => Promise<void>>();
  const oldHome = process.env.CORPFORGE_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-review-path-wait-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-review-path-wait-"));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.push(input.runId);
        await onExecute.get(String(input.context.issueId))?.();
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

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), blockerId = randomUUID(), issueId = randomUUID();
    const userId = `review-path-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Review path fixture", issuePrefix: `P${companyId.slice(0, 6)}`, defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Morgan", adapterType, adapterConfig: {}, status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } },
    ]);
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Blocker", status: "backlog", responsibleUserId: userId, issueNumber: 1 },
      { id: issueId, companyId, title: "Dependent", status: "in_review", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 2 },
    ]);
    return { companyId, agentId, blockerId, issueId, userId };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;
  const block = (f: Fixture) => db.insert(issueRelations).values({ companyId: f.companyId, issueId: f.blockerId, relatedIssueId: f.issueId, type: "blocks" });
  const sweep = async (f: Fixture) => {
    const result = await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
    await heartbeat.drainActiveRunExecutions();
    return result;
  };
  const readIssue = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const readActions = (f: Fixture) => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
  const readRuns = (f: Fixture) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)).orderBy(asc(heartbeatRuns.createdAt));
  const repairContext = (f: Fixture) => ({ issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_review_path_lost",
    reviewPathLost: true, reviewPathConsumedRef: "consumed", reviewPathRecoveryAttempt: 1, maxReviewPathRecoveryAttempts: 1 });

  async function cancelRepairInQueue(f: Fixture) {
    const [repair] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      triggerDetail: "system", status: "queued", scopeKind: "issue", issueId: f.issueId, responsibleUserId: f.userId, contextSnapshot: repairContext(f) }).returning();
    await block(f);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    return repair!.id;
  }

  async function cancelRepairRetry(f: Fixture) {
    const [repair] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      triggerDetail: "system", status: "scheduled_retry", scopeKind: "issue", issueId: f.issueId, responsibleUserId: f.userId,
      scheduledRetryAt: new Date(Date.now() - 1_000), scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1,
      contextSnapshot: { ...repairContext(f), wakeReason: "transient_failure_retry", retryReason: "transient_failure" } }).returning();
    await block(f);
    await heartbeat.promoteDueScheduledRetries();
    return repair!.id;
  }

  const repairs = [["queued", cancelRepairInQueue], ["scheduled retry", cancelRepairRetry]] as const;
  const startedRuns = async (f: Fixture) => {
    const ids = new Set((await readRuns(f)).map(run => run.id));
    return dispatched.filter(id => ids.has(id));
  };
  const seedCancelledRepair = async (cancelRepair: (f: Fixture) => Promise<string>) => {
    const f = await seed();
    const repairId = await cancelRepair(f);
    const [repair] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, repairId));
    expect(repair).toMatchObject({ status: "cancelled", errorCode: "issue_dependencies_blocked", startedAt: null });
    onExecute.set(f.issueId, async () => { await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId)); });
    return f;
  };

  it.each(repairs)("keeps the review waiting when its %s repair was cancelled for open blockers", async (_label, cancelRepair) => {
    const f = await seedCancelledRepair(cancelRepair);
    await sweep(f);
    await sweep(f);
    expect((await readIssue(f)).status).toBe("in_review");
    expect(await readActions(f)).toHaveLength(0);
    expect(await startedRuns(f)).toHaveLength(0);
  }, 180_000);

  it.each(["done", "removed"] as const)("starts the assignee once when the blocker is %s", async change => {
    const f = await seedCancelledRepair(cancelRepairInQueue);
    if (change === "done") await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.blockerId));
    else await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, f.issueId));
    await sweep(f);
    await sweep(f);
    expect(await startedRuns(f)).toHaveLength(1);
    expect((await readIssue(f)).status).toBe("done");
    expect(await readActions(f)).toHaveLength(0);
  }, 180_000);

  it("still escalates when the blocker is cancelled", async () => {
    const f = await seedCancelledRepair(cancelRepairInQueue);
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, f.blockerId));
    await sweep(f);
    expect((await readIssue(f)).status).toBe("blocked");
    expect(await readActions(f)).toHaveLength(1);
  }, 180_000);

  it("shows a wait without a repair run to the board only after its blocker is cancelled", async () => {
    const f = await seed();
    onExecute.set(f.issueId, async () => { await block(f); });
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
      requestedByActorType: "user", requestedByActorId: f.userId, payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_commented" } });
    await heartbeat.drainActiveRunExecutions();
    await sweep(f);
    const boardItems = async () => (await attentionService(db).list(f.companyId, { userId: f.userId })).items
      .filter(item => item.subject.id === f.issueId).map(item => item.sourceKind);
    const whileWaiting = await boardItems();
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, f.blockerId));
    await sweep(f);
    expect((await readIssue(f)).status).toBe("in_review");
    expect({ whileWaiting, afterCancel: await boardItems() }).toEqual({ whileWaiting: [], afterCancel: ["review"] });
  }, 180_000);
});
