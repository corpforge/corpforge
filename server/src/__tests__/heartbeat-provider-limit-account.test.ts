import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { agents, environments, heartbeatRuns, issueComments, issues, projects, projectWorkspaces } from "@corpforge/db";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@corpforge/shared";
import { agentService } from "../services/agents.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { heartbeatService } from "../services/heartbeat.js";
import { pauseAgentByPerson, resumePausedAgent } from "./helpers/agent-pause.js";
import { adapterType, HOUR, useProviderLimitFixture, type ProviderLimitAgent as Fixture, type ProviderLimitCompany as Company } from "./helpers/provider-limit-fixture.js";
import { recoveryPostgresSupport } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping provider limit account tests: ${recoveryPostgresSupport.reason}`);

describePostgres("the account that reported the usage limit", () => {
  const fixture = useProviderLimitFixture("limit-account");
  const { dispatched, executions, probe, provider, contexts, seedCompany, addPerson, limitFailure, seedAgent, wake, reachLimit, addTask, configure, scheduledRetry, waitingAgent, check, settle, expectUntouched, whileListening } = fixture;
  let db: typeof fixture.db;
  let heartbeat: typeof fixture.heartbeat;
  beforeAll(() => { ({ db, heartbeat } = fixture); });
  const changeEngine = (f: Fixture, adapterConfig: Record<string, unknown> = {}) =>
    agentService(db).update(f.agentId, { adapterType: "claude_local", adapterConfig });
  const started = async (f: Fixture) => (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId),
    sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${f.issueId}`))).filter(run => dispatched.has(run.id));
  const expectStartedOnce = async (f: Fixture) => {
    await expect.poll(async () => { await settle(); return (await started(f)).length; }, { timeout: 15_000 }).toBe(1);
    await settle();
    const [run, ...others] = await started(f);
    expect(others).toEqual([]);
    expect(executions.filter(runId => runId === run!.id)).toHaveLength(1);
  };
  const expectHeld = async (f: Fixture) => {
    const task = await addTask(f);
    expect(task.waiting?.contextSnapshot).toMatchObject({ wakeReason: "provider_limit_retry" });
    return task;
  };
  const expectStarted = async (f: Fixture, issue: Partial<typeof issues.$inferInsert> = {}) => {
    const task = await addTask(f, issue);
    expect(task.waiting).toBeUndefined();
    expect(await started(task)).toHaveLength(1);
  };
  const limitedRun = async (f: Fixture, values: Partial<typeof heartbeatRuns.$inferInsert> = {}) => {
    const { providerLimitIdentity } = (await reachLimit(f)).contextSnapshot!;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, ...limitFailure(),
      scopeKind: "issue", issueId: f.issueId, responsibleUserId: f.userId, contextSnapshot: { issueId: f.issueId, providerLimitIdentity }, ...values }).returning();
    return run!;
  };
  const waits = {
    "a scheduled retry": (company: Company) => waitingAgent(company),
    "a failed run's quota retry": async (company: Company) => {
      const f = await seedAgent(company, {}, { status: "in_progress" });
      expect(await heartbeat.scheduleBoundedRetry((await limitedRun(f)).id)).toMatchObject({ outcome: "scheduled" });
      return f;
    },
    "a quota monitor": async (company: Company) => {
      const f = await seedAgent(company);
      const source = await limitedRun(f);
      const resetAt = new Date(Date.now() + 5 * HOUR);
      await db.update(issues).set({ status: "in_progress", monitorNextCheckAt: resetAt, executionPolicy: { mode: "normal", commentRequired: true, stages: [],
        monitor: { nextCheckAt: resetAt.toISOString(), notes: null, scheduledBy: "assignee", kind: "external_service",
          serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: source.id, recoveryPolicy: "wake_owner" } } }).where(eq(issues.id, f.issueId));
      return f;
    },
  };
  const names = Object.keys(waits) as Array<keyof typeof waits>;

  it("does not hold new work for the limit of the engine that the agent used before, and holds it again after it returns", async () => {
    const f = await seedAgent(await seedCompany());
    await reachLimit(f);
    await changeEngine(f);
    await expectStarted(f);
    await agentService(db).update(f.agentId, { adapterType, adapterConfig: {} });
    await expectHeld(f);
  }, 60_000);

  it.each(names)("starts %s once after the engine changes", async name => {
    const f = await waits[name](await seedCompany());
    await whileListening(heartbeatService(db), async errors => {
      expect(await started(f)).toEqual([]);
      await changeEngine(f);
      await expectStartedOnce(f);
      expect(errors).toEqual([]);
    });
    await whileListening(heartbeatService(db), settle);
    await expectStartedOnce(f);
    expect(probe.calls).toBe(0);
  }, 60_000);

  it.each(names)("starts %s once when CorpForge restarts after the engine change", async name => {
    const f = await waits[name](await seedCompany());
    await changeEngine(f);
    await settle();
    expect(await started(f)).toEqual([]);
    const restarted = heartbeatService(db);
    await Promise.all([restarted, heartbeat].map(service => whileListening(service, async errors => { expect(errors).toEqual([]); })));
    await restarted.resumeQueuedRuns();
    await restarted.drainActiveRunExecutions();
    await expectStartedOnce(f);
  }, 60_000);

  it("keeps waiting for the limit of the new engine and starts at its reset", async () => {
    const company = await seedCompany();
    const other = await seedAgent(company, {}, {}, "claude_local");
    const f = await waitingAgent(company);
    const resetAt = new Date(Date.now() + 8000);
    await reachLimit(other, resetAt);
    await whileListening(heartbeatService(db), async errors => {
      await changeEngine(f);
      await new Promise(resolve => setTimeout(resolve, 1500));
      expect(Date.now()).toBeLessThan(resetAt.getTime());
      await expectUntouched(f.waiting);
      await expect.poll(async () => { await settle(); return (await started(f)).length; }, { timeout: 20_000 }).toBe(1);
      expect((await started(f))[0]!.startedAt!.getTime()).toBeGreaterThanOrEqual(resetAt.getTime());
      expect(errors).toEqual([]);
    });
  }, 60_000);

  it("moves work that reaches the old reset to the later reset of the new engine", async () => {
    const company = await seedCompany();
    const later = new Date(Date.now() + 9 * HOUR);
    await reachLimit(await seedAgent(company, {}, {}, "claude_local"), later);
    const f = await waitingAgent(company);
    await changeEngine(f);
    await whileListening(heartbeatService(db), async () => {});
    await expectUntouched(f.waiting);
    await heartbeat.promoteDueScheduledRetries(new Date(f.waiting.scheduledRetryAt!.getTime() + 1));
    await settle();
    expect(await started(f)).toEqual([]);
    expect((await scheduledRetry(f))!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(later.getTime());
  }, 60_000);

  it("knows the account when extra arguments select the model", async () => {
    const company = await seedCompany();
    const moved = await waitingAgent(company);
    await changeEngine(moved, { extraArgs: ["--model", "opus"] });
    await expectStarted(moved);
    await whileListening(heartbeatService(db), settle);
    await expectStartedOnce(moved);

    const limitedWithArguments = await seedAgent(company, { extraArgs: ["--model", "opus"] });
    await reachLimit(limitedWithArguments);
    await expectHeld(limitedWithArguments);
    await changeEngine(limitedWithArguments);
    await expectStarted(limitedWithArguments);
  }, 60_000);

  it("holds the other agents of the company that use the same account and model", async () => {
    const company = await seedCompany();
    const resetAt = new Date(Date.now() + 3 * HOUR);
    const source = await reachLimit(await seedAgent(company, { model: "model-one" }), resetAt);
    const same = await expectHeld(await seedAgent(company, { model: "model-one" }));
    expect(same.waiting!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(resetAt.getTime());
    const [held] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, same.waiting!.retryOfRunId!));
    expect(held!.resultJson).toMatchObject({ providerLimitWait: { sourceRunId: source.id } });
    await expectStarted(await seedAgent(company, { model: "model-two" }));
    await expectStarted(await seedAgent(company, { model: "model-one", env: { OPENAI_API_KEY: "other-account" } }));
    await expectStarted(await seedAgent(company, { extraArgs: ["--model", "model-one"] }));
    await expectStarted(await seedAgent(await seedCompany(), { model: "model-one" }));
  }, 90_000);

  it("holds the other models of the agent that reached the limit", async () => {
    const f = await seedAgent(await seedCompany(), { model: "model-one" });
    await reachLimit(f);
    await configure(f, { model: "model-two" });
    await expectHeld(f);
  }, 60_000);

  it("finds the limit of the account behind many later limits of another account", async () => {
    const f = await seedAgent(await seedCompany());
    await reachLimit(f);
    await db.insert(heartbeatRuns).values(Array.from({ length: 25 }, () => ({ companyId: f.companyId, agentId: f.agentId, ...limitFailure(new Date(Date.now() + HOUR), 0),
      contextSnapshot: { providerLimitIdentity: { account: "another-account", model: "default" } } })));
    const held = await expectHeld(f);
    expect(held.waiting!.scheduledRetryAt!.getTime()).toBeGreaterThan(Date.now() + 4 * HOUR);
  }, 60_000);

  it("releases every agent of the account after one of them succeeds", async () => {
    const company = await seedCompany();
    await reachLimit(await seedAgent(company));
    const [working, other] = [await seedAgent(company), await seedAgent(company)];
    const { providerLimitIdentity } = (await reachLimit(working)).contextSnapshot!;
    await db.insert(heartbeatRuns).values({ companyId: company.companyId, agentId: working.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "succeeded", startedAt: new Date(Date.now() - HOUR), finishedAt: new Date(), contextSnapshot: { providerLimitIdentity } });
    await expectHeld(other);
    await wake(working, true);
    expect(await started(working)).toHaveLength(1);
    await expectStarted(other);
  }, 60_000);

  it("releases every agent of the account after a check, also when the agent that failed waits for something else", async () => {
    const company = await seedCompany();
    const failed = await seedAgent(company, { model: "model-one" });
    await reachLimit(failed);
    const waiting = await seedAgent(company, { model: "model-one" });
    await wake(waiting);
    await configure(failed, { env: { OPENAI_API_KEY: "other-account" } });
    await reachLimit(failed);
    await expectHeld(failed);
    await configure(failed, { model: "model-one" });
    expect(await check(waiting)).toMatchObject({ outcome: "usage_available" });
    await settle();
    await expectStarted(await seedAgent(company, { model: "model-one" }));
    await expectStarted(failed);
  }, 90_000);

  it("keeps holding work for a limit that was saved without an account", async () => {
    const company = await seedCompany();
    const f = await seedAgent(company);
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, ...limitFailure() });
    await wake(f);
    const waiting = (await scheduledRetry(f))!;
    await changeEngine(f);
    await expectHeld(f);
    await whileListening(heartbeatService(db), settle);
    await expectUntouched(waiting);
    await expectStarted(await seedAgent(company));
  }, 60_000);

  it("does not start a paused agent or a cancelled task after the engine changes", async () => {
    const company = await seedCompany();
    const [paused, cancelled] = [await waitingAgent(company), await waitingAgent(company)];
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", pauseReason: "manual" }).where(eq(agents.id, paused.agentId));
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, cancelled.issueId));
    await whileListening(heartbeatService(db), async errors => {
      for (const f of [paused, cancelled]) await changeEngine(f);
      await new Promise(resolve => setTimeout(resolve, 2500));
      await settle();
      expect(errors).toEqual([]);
    });
    await expectUntouched(paused.waiting);
    expect(await started(cancelled)).toEqual([]);
  }, 60_000);

  it("starts nothing when a change keeps the account", async () => {
    const f = await waitingAgent(await seedCompany());
    await whileListening(heartbeatService(db), async () => {
      for (const change of [{ name: `Renamed ${f.agentId.slice(0, 6)}` }, { adapterConfig: { promptTemplate: "New instructions" } }, { adapterConfig: { model: "model-two" } }]) {
        await agentService(db).update(f.agentId, change);
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      await settle();
    });
    await expectUntouched(f.waiting);
  }, 60_000);

  it("waits again after it returns to an account whose limit has no model, also after a success with another account", async () => {
    const f = await seedAgent(await seedCompany(), { extraArgs: ["--model", "opus"] });
    await reachLimit(f);
    await changeEngine(f);
    await expectStarted(f);
    await agentService(db).update(f.agentId, { adapterType, adapterConfig: { extraArgs: ["--model", "opus"] } });
    await expectHeld(f);
    await wake(f, true);
    expect(await started(f)).toHaveLength(1);
    await expectStarted(f);
  }, 60_000);

  it("finds a limit that is still active behind many later limits of other agents that already ended", async () => {
    const company = await seedCompany();
    const [f, other] = [await seedAgent(company), await seedAgent(company)];
    const { providerLimitIdentity } = (await reachLimit(f)).contextSnapshot!;
    await db.insert(heartbeatRuns).values(Array.from({ length: 25 }, () => ({ companyId: f.companyId, agentId: other.agentId, ...limitFailure(new Date(Date.now() - 1000), 0),
      contextSnapshot: { providerLimitIdentity } })));
    const held = await expectHeld(f);
    expect(held.waiting!.scheduledRetryAt!.getTime()).toBeGreaterThan(Date.now() + 4 * HOUR);
  }, 60_000);

  it("waits for the reset in the provider's failure when the run also recorded an earlier time that already ended", async () => {
    const f = await seedAgent(await seedCompany());
    const { providerLimitIdentity } = (await reachLimit(f, new Date(Date.now() + HOUR))).contextSnapshot!;
    const failure = limitFailure(new Date(Date.now() - 1000), 0);
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, ...failure, contextSnapshot: { providerLimitIdentity },
      resultJson: { ...failure.resultJson, providerFailure: { schema: "corpforge.provider-failure.v1", provider: "openai", phase: "turn", category: "rate_limit",
        retryability: "transient", message: "Usage limit reached", retryAt: new Date(Date.now() + 6 * HOUR).toISOString() } } });
    const held = await expectHeld(f);
    expect(held.waiting!.scheduledRetryAt!.getTime()).toBeGreaterThan(Date.now() + 5 * HOUR);
  }, 60_000);

  it.each([true, false])("holds project work without a task for the limit of the project's credential (workspace=%s)", async workspace => {
    const f = await seedAgent(await seedCompany());
    const [remote] = await db.insert(environments).values({ name: `Remote ${f.agentId}`, driver: "ssh", envVars: {} }).returning();
    const [project] = await db.insert(projects).values({ companyId: f.companyId, name: "Own credential", env: { OPENAI_API_KEY: "project-account" },
      ...(workspace ? {} : { environmentId: remote!.id }) }).returning();
    if (workspace) await db.insert(projectWorkspaces).values({ companyId: f.companyId, projectId: project!.id, name: "Files", cwd: process.cwd(), isPrimary: true });
    const wakeProject = async (manual: boolean) => {
      const run = await heartbeat.wakeup(f.agentId, { ...(manual ? { source: "on_demand", triggerDetail: "manual" } : { source: "automation", triggerDetail: "system" }),
        reason: "project_work", contextSnapshot: { projectId: project!.id } });
      await heartbeat.drainActiveRunExecutions();
      return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id)))[0]!;
    };
    provider.resetAt = new Date(Date.now() + 5 * HOUR);
    expect(await wakeProject(true)).toMatchObject({ errorCode: "provider_quota", contextSnapshot: { providerLimitIdentity: { account: expect.any(String) } } });
    provider.resetAt = null;
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "scheduled_retry")));
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    const held = await wakeProject(false);
    expect(held).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
    expect(dispatched.has(held.id)).toBe(false);
    await whileListening(heartbeatService(db), settle);
    expect(await scheduledRetry(f)).toMatchObject({ retryOfRunId: held.id });
  }, 60_000);

  it("holds a continuation for the limit of the person who will be responsible for it", async () => {
    const company = await seedCompany();
    const other = await addPerson(company);
    const connections = aiConnectionService(db);
    for (const userId of [company.userId, other]) {
      const grant = await connections.save(company.companyId, userId, { provider: "openai", method: "api_key", ownership: "personal", name: userId,
        apiKey: `fixture-${userId}`, agentIds: [], allAgents: true }, `fixture-${userId}`);
      await connections.setDefault(company.companyId, userId, grant.grantId);
    }
    const f = await seedAgent(company);
    await db.update(agents).set({ runtimeConfig: { aiConnection: { provider: "openai", method: "api_key", mode: "responsible_user" } } }).where(eq(agents.id, f.agentId));
    const verified = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    try {
      const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorUserId: other, body: "Continue" }).returning();
      provider.resetAt = new Date(Date.now() + 5 * HOUR);
      await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
        payload: { issueId: f.issueId, commentId: comment!.id }, contextSnapshot: { issueId: f.issueId, wakeCommentId: comment!.id, wakeCommentIds: [comment!.id] } });
      await heartbeat.drainActiveRunExecutions();
      provider.resetAt = null;
      const [failed] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.errorCode, "provider_quota")));
      expect(failed).toMatchObject({ responsibleUserId: other });
      await db.update(issues).set({ status: "todo", monitorNextCheckAt: null, executionPolicy: null, executionRunId: null, checkoutRunId: null }).where(eq(issues.id, f.issueId));
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(and(eq(heartbeatRuns.agentId, f.agentId), inArray(heartbeatRuns.status, ["scheduled_retry", "queued"])));
      await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));

      await wake(f);
      const waiting = await scheduledRetry(f);
      expect(waiting).toMatchObject({ responsibleUserId: other, contextSnapshot: { wakeReason: "provider_limit_retry" } });
      await whileListening(heartbeatService(db), settle);
      await expectUntouched(waiting!);
      await expectStarted(f);
    } finally { verified.mockRestore(); }
  }, 90_000);

  it("starts work once when the account changes while the wait is being saved", async () => {
    const f = await seedAgent(await seedCompany(), { env: { OPENAI_API_KEY: "account-a" } });
    await reachLimit(f);
    const name = `change_account_${randomUUID().replaceAll("-", "")}`;
    await db.execute(sql.raw(`create function ${name}() returns trigger language plpgsql as $$ begin
      update agents set adapter_config = '{"env":{"OPENAI_API_KEY":"account-b"}}' where id = new.agent_id; return new; end $$;
      create trigger ${name} after update on heartbeat_runs for each row when (new.agent_id = '${f.agentId}' and new.error_code = 'provider_limit_wait')
      execute function ${name}();`));
    try {
      await whileListening(heartbeatService(db), async errors => {
        await wake(f);
        await expectStartedOnce(f);
        expect(errors).toEqual([]);
      });
    } finally { await db.execute(sql.raw(`drop function ${name}() cascade`)); }
  }, 60_000);

  it("starts the quota retry once when the account changed while the run that failed was still working", async () => {
    const f = await seedAgent(await seedCompany(), { env: { OPENAI_API_KEY: "account-a" } });
    await whileListening(heartbeatService(db), async errors => {
      provider.resetAt = new Date(Date.now() + 5 * HOUR);
      provider.during = async () => {
        provider.during = async () => { provider.resetAt = null; };
        await configure(f, { env: { OPENAI_API_KEY: "account-b" } });
        await new Promise(resolve => setTimeout(resolve, 2500));
      };
      await wake(f);
      await expectStartedOnce(f);
      expect(errors).toEqual([]);
    });
    expect(await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.errorCode, "provider_quota")))).toHaveLength(1);
  }, 60_000);

  it("starts a wait once when its agent resumes after its account changed during the pause", async () => {
    const f = await waitingAgent(await seedCompany());
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"], pauseReason: "manual" }).where(eq(agents.id, f.agentId));
    await whileListening(heartbeatService(db), async errors => {
      await changeEngine(f);
      await new Promise(resolve => setTimeout(resolve, 2500));
      await expectUntouched(f.waiting);
      await resumePausedAgent(db, f.agentId);
      await expectStartedOnce(f);
      expect(errors).toEqual([]);
    });
  }, 60_000);

  it("starts work once when a real pause stopped the wait and the sweep and the limit recovery both run after the resume", async () => {
    const f = await waitingAgent(await seedCompany());
    await pauseAgentByPerson(db, f.agentId);
    await heartbeat.cancelActiveForAgent(f.agentId);
    await whileListening(heartbeatService(db), async errors => {
      await changeEngine(f);
      await resumePausedAgent(db, f.agentId);
      for (let pass = 0; pass < 3; pass += 1) {
        await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
        await heartbeat.promoteDueScheduledRetries(new Date());
        await settle();
      }
      await expectStartedOnce(f);
      expect(errors).toEqual([]);
    });
  }, 60_000);

  it("tries the waits of an earlier fingerprint of the same account once after an upgrade", async () => {
    const f = await waitingAgent(await seedCompany());
    await addTask(f);
    await db.update(heartbeatRuns).set({ contextSnapshot: sql`jsonb_set(${heartbeatRuns.contextSnapshot}, '{providerLimitIdentity,account}', '"earlier-fingerprint"')` })
      .where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.errorCode, "provider_quota")));
    provider.resetAt = new Date(Date.now() + 5 * HOUR);
    const before = contexts.length;
    await whileListening(heartbeatService(db), settle);
    await settle();
    const tried = contexts.slice(before).map(context => context.issueId);
    expect(tried.length).toBeGreaterThan(0);
    expect(new Set(tried).size).toBe(tried.length);
    for (let restart = 0; restart < 2; restart += 1) await whileListening(heartbeatService(db), settle);
    expect(contexts.length - before).toBe(tried.length);
  }, 60_000);
});
