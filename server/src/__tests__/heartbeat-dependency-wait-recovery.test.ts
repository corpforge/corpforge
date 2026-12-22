import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issueRecoveryActions, issueRelations, issues } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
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
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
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

  async function seed(status: "todo" | "in_progress") {
    const companyId = randomUUID(), agentId = randomUUID(), blockerId = randomUUID(), issueId = randomUUID(), retryId = randomUUID();
    const userId = `dependency-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Dependency wait fixture", issuePrefix: `D${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Morgan", adapterType, adapterConfig: {}, status: "idle" });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Blocker", status: "backlog", responsibleUserId: userId, issueNumber: 1 },
      { id: issueId, companyId, title: "Dependent", status, assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 2 },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" });
    await db.insert(heartbeatRuns).values({ id: retryId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
      status: "scheduled_retry", scopeKind: "issue", issueId, responsibleUserId: userId,
      scheduledRetryAt: new Date(Date.now() - 1_000), scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 2,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "transient_failure_retry", retryReason: "transient_failure" } });
    await heartbeat.promoteDueScheduledRetries();
    const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retryId));
    expect(retry).toMatchObject({ status: "cancelled", errorCode: "issue_dependencies_blocked", startedAt: null });
    return { companyId, agentId, blockerId, issueId };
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
});
