import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agents, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@corpforge/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping provider limit route tests: ${recoveryPostgresSupport.reason}`);

describePostgres("provider usage limit check routes", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let probes = 0;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("provider-limit-routes-");
    db = createDb(temporary.connectionString);
    registerServerAdapter({
      type: "codex_local", supportsLocalAgentJwt: false,
      execute: async () => { throw new Error("A limited account must not start work"); },
      testEnvironment: async () => {
        probes += 1;
        return { adapterType: "codex_local", status: "warn", testedAt: new Date().toISOString(),
          checks: [{ code: "codex_hello_probe_usage_limited", level: "warn", usageLimited: true, message: "Limited" }] };
      },
    });
  }, 60_000);

  beforeEach(() => { probes = 0; });

  afterAll(async () => {
    unregisterServerAdapter("codex_local");
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), userId = `route-user-${companyId}`;
    const resetAt = new Date(Date.now() + 5 * 60 * 60_000);
    await db.insert(companies).values({ id: companyId, name: "Limit routes", issuePrefix: `L${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "admin" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Waiting agent", adapterType: "codex_local", status: "idle", adapterConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Waiting work", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId });
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "scheduled_retry", invocationSource: "automation", triggerDetail: "system",
      scheduledRetryAt: resetAt, scheduledRetryAttempt: 1, scheduledRetryReason: "ai_connection_pool_wait", responsibleUserId: userId,
      contextSnapshot: { issueId, wakeReason: "provider_limit_retry" } });
    return { companyId, agentId, issueId, userId, resetAt };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  function app(actor: Express.Request["actor"]) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { req.actor = actor; next(); });
    server.use("/api", issueRoutes(db, {} as never));
    server.use("/api", agentRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const board = (f: Fixture): Express.Request["actor"] => ({ type: "board", userId: f.userId, companyIds: [f.companyId],
    memberships: [{ companyId: f.companyId, membershipRole: "admin", status: "active" }], isInstanceAdmin: false, source: "session" });
  const paths = (f: Fixture) => [`/api/issues/${f.issueId}/provider-limit/check-now`, `/api/agents/${f.agentId}/provider-limit/check-now`];
  const activity = (f: Fixture) => db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId));

  it("returns the wait and the result, and logs who checked", async () => {
    const f = await seed();
    const waiting = await request(app(board(f))).get(`/api/agents/${f.agentId}/provider-limit`);
    expect(waiting.body).toEqual({ waiting: 1, resetAt: f.resetAt.toISOString() });
    for (const path of paths(f)) {
      const response = await request(app(board(f))).post(path).send({});
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body).toMatchObject({ outcome: "still_limited", resumed: 0 });
    }
    expect(probes).toBe(2);
    const rows = (await activity(f)).filter(row => row.action.endsWith("provider_limit_checked"));
    expect(rows.map(row => row.action).sort()).toEqual(["agent.provider_limit_checked", "issue.provider_limit_checked"]);
    for (const row of rows) expect(row).toMatchObject({ actorType: "user", actorId: f.userId, details: { outcome: "still_limited", resumed: 0 } });
  }, 60_000);

  it("refuses agents and people from another company without sending a request", async () => {
    const f = await seed();
    const other = await seed();
    const agent: Express.Request["actor"] = { type: "agent", agentId: f.agentId, companyId: f.companyId, runId: randomUUID(), source: "agent_jwt" };
    for (const path of paths(f)) {
      expect((await request(app(agent)).post(path).send({})).status).toBe(403);
      expect([403, 404]).toContain((await request(app(board(other))).post(path).send({})).status);
    }
    expect([403, 404]).toContain((await request(app(board(other))).get(`/api/agents/${f.agentId}/provider-limit`)).status);
    expect(probes).toBe(0);
    expect((await activity(f)).filter(row => row.action.endsWith("provider_limit_checked"))).toEqual([]);
  }, 60_000);
});
