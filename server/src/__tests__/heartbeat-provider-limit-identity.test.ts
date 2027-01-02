import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { heartbeatRuns, issueComments, runIdentityContexts } from "@corpforge/db";
import { initializeRunIdentity } from "../services/run-identity.js";
import { HOUR, useProviderLimitFixture, type ProviderLimitAgent as Fixture } from "./helpers/provider-limit-fixture.js";
import { recoveryPostgresSupport } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping provider limit identity tests: ${recoveryPostgresSupport.reason}`);

describePostgres("the identity of work that waited for a usage limit", () => {
  const fixture = useProviderLimitFixture("limit-identity");
  const { seedCompany, addPerson, seedAgent, reachLimit, scheduledRetry, settle, read, executions } = fixture;
  let db: typeof fixture.db;
  let heartbeat: typeof fixture.heartbeat;
  beforeAll(() => { ({ db, heartbeat } = fixture); });

  const continuationOf = (cause: string, person: (f: Fixture) => Promise<string | null>) => async (f: Fixture) => {
    const [earlier] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running", invocationSource: "automation",
      triggerDetail: "system", scopeKind: "issue", issueId: f.issueId, contextSnapshot: { issueId: f.issueId } }).returning();
    const userId = await person(f);
    await initializeRunIdentity(db, { companyId: f.companyId, runId: earlier!.id, issueId: f.issueId, responsibleUserId: userId, cause });
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, earlier!.id));
    return { userId, context: {} };
  };
  const origins = {
    "the company default": { cause: "company_default", arrange: continuationOf("company_default", addPerson) },
    "an explicitly absent person": { cause: "issue_assigned", arrange: continuationOf("routine", async () => null) },
    "the author of a message": { cause: "instruction", arrange: async (f: Fixture) => {
      const userId = await addPerson(f);
      const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorUserId: userId, body: "Continue" }).returning();
      return { userId, context: { wakeCommentId: comment!.id, wakeCommentIds: [comment!.id] } };
    } },
  };
  const names = Object.keys(origins) as Array<keyof typeof origins>;

  const identityOf = async (runId: string) => {
    const [identity] = await db.select({ userId: runIdentityContexts.responsibleUserId, cause: runIdentityContexts.cause }).from(heartbeatRuns)
      .innerJoin(runIdentityContexts, eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId)).where(eq(heartbeatRuns.id, runId));
    return identity;
  };
  const wakeTask = async (f: Fixture, context: Record<string, unknown>) => {
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, ...context } });
    await heartbeat.drainActiveRunExecutions();
  };
  const reachRetryTime = async (waiting: typeof heartbeatRuns.$inferSelect) => {
    await heartbeat.promoteDueScheduledRetries(new Date(waiting.scheduledRetryAt!.getTime() + 1));
    await settle();
  };
  const endLimit = (f: Fixture) => db.update(heartbeatRuns).set({ startedAt: new Date(Date.now() - 48 * HOUR), finishedAt: new Date(Date.now() - 47 * HOUR) }).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.errorCode, "provider_quota")));

  it.each(names)("keeps %s after one wait and after two waits", async name => {
    const { cause, arrange } = origins[name];
    for (const waits of [0, 1, 2]) {
      const f = await seedAgent(await seedCompany());
      if (waits) await reachLimit(f);
      const { userId, context } = await arrange(f);
      await wakeTask(f, context);
      const held: string[] = [];
      for (let wait = 1; wait <= waits; wait += 1) {
        const waiting = (await scheduledRetry(f))!;
        expect(await read(waiting.retryOfRunId!)).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
        held.push(waiting.retryOfRunId!);
        if (wait === waits) await endLimit(f);
        await reachRetryTime(waiting);
      }
      const [finished] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "succeeded"),
        inArray(heartbeatRuns.id, executions), sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${f.issueId}`)).orderBy(desc(heartbeatRuns.createdAt));
      expect(finished, `${waits} waits`).toMatchObject({ responsibleUserId: userId, retryOfRunId: held.at(-1) ?? null });
      expect(await identityOf(finished!.id), `${waits} waits`).toEqual({ userId, cause });
      expect(new Set(held).size).toBe(waits);
    }
  }, 90_000);
});
