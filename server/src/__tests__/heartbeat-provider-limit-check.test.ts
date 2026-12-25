import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AdapterEnvironmentCheck } from "@corpforge/adapter-utils";
import { agentRuntimeState, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues, projects } from "@corpforge/db";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@corpforge/shared";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { agentService } from "../services/agents.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping provider limit check tests: ${recoveryPostgresSupport.reason}`);

const HOUR = 60 * 60_000;
const available: AdapterEnvironmentCheck[] = [{ code: "codex_hello_probe_passed", level: "info", message: "Codex hello probe succeeded." }];
const limited: AdapterEnvironmentCheck[] = [{ code: "codex_hello_probe_usage_limited", level: "warn", usageLimited: true, message: "Limited" }];

describePostgres("provider usage limit check", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatched = new Set<string>();
  type Setup = { model: string | null; key: string | null };
  const probe = { checks: available, calls: 0, models: [] as Array<string | null>, before: async () => {}, limited: (_setup: Setup) => false };
  const provider = { resetAt: null as Date | null };
  const setupOf = (config: Record<string, unknown>): Setup => ({
    model: typeof config.model === "string" ? config.model : null,
    key: String((config.env as Record<string, unknown> | undefined)?.OPENAI_API_KEY ?? "") || null,
  });
  const contexts: Array<Record<string, unknown>> = [];
  const oldHome = process.env.CORPFORGE_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-provider-check-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "corpforge-provider-check-"));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        contexts.push(input.context);
        if (provider.resetAt) {
          return { exitCode: 1, signal: null, timedOut: false, errorCode: "provider_quota", errorFamily: "provider_quota",
            errorMessage: "Usage limit reached", retryNotBefore: provider.resetAt.toISOString() };
        }
        dispatched.add(input.runId);
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async input => {
        const setup = setupOf(input.config);
        probe.calls += 1;
        probe.models.push(setup.model);
        await probe.before();
        const checks = probe.limited(setup) ? limited : probe.checks;
        return { adapterType, testedAt: new Date().toISOString(), checks,
          status: checks.some(check => check.level === "error") ? "fail" : checks.some(check => check.level === "warn") ? "warn" : "pass" };
      },
    });
  }, 60_000);

  beforeEach(() => {
    probe.checks = available;
    probe.calls = 0;
    probe.models = [];
    probe.before = async () => {};
    probe.limited = () => false;
    provider.resetAt = null;
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.CORPFORGE_HOME; else process.env.CORPFORGE_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const userId = `check-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Check user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Check fixture", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    return { companyId, userId, actor: { actorType: "user" as const, actorId: userId } };
  }
  type Company = Awaited<ReturnType<typeof seedCompany>>;

  const limitFailure = (resetAt = new Date(Date.now() + 5 * HOUR), minutesAgo = 16) => ({
    invocationSource: "automation", triggerDetail: "system", status: "failed", errorCode: "provider_quota",
    startedAt: new Date(Date.now() - (minutesAgo + 2) * 60_000), finishedAt: new Date(Date.now() - minutesAgo * 60_000),
    resultJson: { errorFamily: "provider_quota", retryNotBefore: resetAt.toISOString(),
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
  });

  async function seedAgent(company: Company, adapterConfig: Record<string, unknown> = {}, issue: Partial<typeof issues.$inferInsert> = {}) {
    const agentId = randomUUID(), issueId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId: company.companyId, name: `Agent ${agentId.slice(0, 6)}`, adapterType, status: "idle", adapterConfig });
    await db.insert(issues).values({ id: issueId, companyId: company.companyId, title: "Limited work", status: "todo", assigneeAgentId: agentId, responsibleUserId: company.userId, ...issue });
    return { ...company, agentId, issueId };
  }
  type Fixture = Awaited<ReturnType<typeof seedAgent>>;

  async function wake(f: Fixture) {
    await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    await heartbeat.drainActiveRunExecutions();
  }
  async function reachLimit(f: Fixture, resetAt = new Date(Date.now() + 5 * HOUR), issue: Partial<typeof issues.$inferInsert> = {}) {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Reached the limit", status: "todo", assigneeAgentId: f.agentId,
      responsibleUserId: f.userId, ...issue });
    provider.resetAt = resetAt;
    await wake({ ...f, issueId });
    provider.resetAt = null;
    const [failed] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.errorCode, "provider_quota"),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`));
    expect(failed).toMatchObject({ status: "failed" });
    await db.update(issues).set({ status: "cancelled", monitorNextCheckAt: null, executionPolicy: null, executionRunId: null, checkoutRunId: null }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(and(eq(heartbeatRuns.agentId, f.agentId),
      inArray(heartbeatRuns.status, ["scheduled_retry", "queued"]), sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`));
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    return failed!;
  }
  async function addTask(f: Fixture, issue: Partial<typeof issues.$inferInsert> = {}) {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "More work", status: "todo", assigneeAgentId: f.agentId,
      responsibleUserId: f.userId, ...issue });
    const task = { ...f, issueId };
    await wake(task);
    const waiting = (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "scheduled_retry"),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`)))[0];
    return { ...task, waiting };
  }
  const configure = (f: Fixture, adapterConfig: Record<string, unknown>) =>
    agentService(db).update(f.agentId, { adapterConfig });
  async function scheduledRetry(f: Fixture) {
    return (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "scheduled_retry"))))[0];
  }
  async function waitingAgent(company: Company, adapterConfig: Record<string, unknown> = {}, issue: Partial<typeof issues.$inferInsert> = {}) {
    const f = await seedAgent(company, adapterConfig, issue);
    await reachLimit(f);
    await wake(f);
    const waiting = await scheduledRetry(f);
    expect(waiting?.contextSnapshot).toMatchObject({ wakeReason: "provider_limit_retry" });
    return { ...f, waiting: waiting! };
  }
  const check = (f: Fixture) => heartbeat.checkProviderLimit({ companyId: f.companyId, issueId: f.issueId, actor: f.actor });
  async function settle() {
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
  }
  const read = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  async function expectUntouched(waiting: typeof heartbeatRuns.$inferSelect) {
    expect(await read(waiting.id)).toMatchObject({ status: "scheduled_retry", scheduledRetryAt: waiting.scheduledRetryAt });
    expect(dispatched.has(waiting.id)).toBe(false);
  }

  it("starts a waiting task before the old reset after a real request succeeds", async () => {
    const f = await waitingAgent(await seedCompany());
    expect(await heartbeat.agentProviderLimitWait(f.companyId, f.agentId))
      .toEqual({ waiting: 1, resetAt: f.waiting.scheduledRetryAt!.toISOString() });
    expect(await check(f)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 0 });
    await settle();
    expect(await read(f.waiting.id)).toMatchObject({ status: "succeeded", errorCode: null });
    expect(probe.calls).toBe(1);
    expect(await check(f)).toMatchObject({ outcome: "nothing_waiting" });
    expect(probe.calls).toBe(1);
  }, 60_000);

  it("resumes every agent of the account and leaves other accounts and companies waiting", async () => {
    const company = await seedCompany();
    const first = await waitingAgent(company);
    const second = await waitingAgent(company, { env: { GIT_AUTHOR_NAME: "Second" } });
    const otherAccount = await waitingAgent(company, { env: { OPENAI_API_KEY: "other-account" } });
    const otherCompany = await waitingAgent(await seedCompany());
    const idle = await seedAgent(company);
    await reachLimit(idle);

    expect(await check(first)).toMatchObject({ outcome: "usage_available", resumed: 2, keptWaiting: 0 });
    await settle();
    expect(dispatched.has(first.waiting.id)).toBe(true);
    expect(dispatched.has(second.waiting.id)).toBe(true);
    await expectUntouched(otherAccount.waiting);
    await expectUntouched(otherCompany.waiting);
    await wake(idle);
    expect(await scheduledRetry(idle)).toBeUndefined();
  }, 60_000);

  it.each([
    ["still_limited", limited, "still reports a usage limit"],
    ["check_failed", [{ code: "codex_hello_probe_timed_out", level: "warn", message: "Timed out" }], "did not answer in time"],
    ["check_failed", [{ code: "codex_command_unresolvable", level: "error", message: "Missing" }], "command was not found"],
    ["check_failed", [{ code: "codex_hello_probe_auth_required", level: "warn", message: "Log in" }], "credentials"],
    ["check_failed", [{ code: "ai_connection_api_key_reverified", level: "info", message: "Key works" }], "does not send a request that proves usage"],
  ] as Array<[string, AdapterEnvironmentCheck[], string]>)("starts nothing and keeps the time when the check reports %s (%#)", async (outcome, checks, message) => {
    const f = await waitingAgent(await seedCompany());
    probe.checks = checks;
    const result = await check(f);
    expect(result).toMatchObject({ outcome, resumed: 0 });
    expect(result.message).toContain(message);
    await settle();
    await expectUntouched(f.waiting);
  }, 60_000);

  it("waits again for a limit reported after the check", async () => {
    const f = await waitingAgent(await seedCompany());
    await check(f);
    await settle();
    const later = new Date(Date.now() + 3 * HOUR);
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, ...limitFailure(later, 0) });
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
    await wake(f);
    const again = await scheduledRetry(f);
    expect(again?.contextSnapshot).toMatchObject({ wakeReason: "provider_limit_retry" });
    expect(again!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(later.getTime());
  }, 60_000);

  it("does not let an earlier check clear a limit reported while it ran", async () => {
    const f = await waitingAgent(await seedCompany());
    probe.before = async () => {
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, ...limitFailure(new Date(Date.now() + 2 * HOUR), 0) });
    };
    await check(f);
    await settle();
    expect(dispatched.has(f.waiting.id)).toBe(false);
    expect((await scheduledRetry(f))?.contextSnapshot).toMatchObject({ wakeReason: "provider_limit_retry" });
  }, 60_000);

  it("resumes a quota monitor and a failed run's quota retry, and leaves an activity-hours wait alone", async () => {
    const company = await seedCompany();
    const monitored = await seedAgent(company);
    const sourceRunId = randomUUID();
    const resetAt = new Date(Date.now() + 4 * HOUR);
    const recorded = { providerLimitIdentity: (await reachLimit(monitored, resetAt)).contextSnapshot?.providerLimitIdentity };
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId: company.companyId, agentId: monitored.agentId, ...limitFailure(resetAt),
      scopeKind: "issue", issueId: monitored.issueId, responsibleUserId: company.userId, contextSnapshot: { issueId: monitored.issueId, ...recorded } });
    await db.update(issues).set({ status: "in_progress", monitorNextCheckAt: resetAt, executionPolicy: { mode: "normal", commentRequired: true, stages: [],
      monitor: { nextCheckAt: resetAt.toISOString(), notes: null, scheduledBy: "assignee", kind: "external_service",
        serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId, recoveryPolicy: "wake_owner" } } })
      .where(eq(issues.id, monitored.issueId));

    const retried = await seedAgent(company);
    const [failed] = await db.insert(heartbeatRuns).values({ companyId: company.companyId, agentId: retried.agentId, ...limitFailure(resetAt),
      scopeKind: "issue", issueId: retried.issueId, responsibleUserId: company.userId, contextSnapshot: { issueId: retried.issueId, ...recorded } }).returning();
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, retried.issueId));
    expect(await heartbeat.scheduleBoundedRetry(failed!.id)).toMatchObject({ outcome: "scheduled" });
    const quotaRetry = (await scheduledRetry(retried))!;
    expect(quotaRetry).toMatchObject({ scheduledRetryReason: "transient_failure", contextSnapshot: { errorFamily: "provider_quota" } });

    const hours = await seedAgent(company);
    const opensAt = new Date(Date.now() + 6 * HOUR);
    const [hoursWait] = await db.insert(heartbeatRuns).values({ companyId: company.companyId, agentId: hours.agentId, status: "scheduled_retry",
      invocationSource: "automation", triggerDetail: "system", scheduledRetryAt: opensAt, scheduledRetryAttempt: 1,
      scheduledRetryReason: "ai_connection_pool_wait", responsibleUserId: company.userId,
      contextSnapshot: { issueId: hours.issueId, wakeReason: "activity_hours_retry" } }).returning();

    expect(await check(monitored)).toMatchObject({ outcome: "usage_available", resumed: 2, keptWaiting: 0 });
    await settle();
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, sourceRunId));
    expect(dispatched.has(successor!.id)).toBe(true);
    expect(dispatched.has(quotaRetry.id)).toBe(true);
    await expectUntouched(hoursWait!);
    expect(await check(hours)).toMatchObject({ outcome: "nothing_waiting" });
  }, 60_000);

  it("keeps a paused agent's wait and time, and never starts a cancelled task", async () => {
    const company = await seedCompany();
    const active = await waitingAgent(company);
    const paused = await waitingAgent(company);
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", pauseReason: "manual" }).where(eq(agents.id, paused.agentId));
    const cancelled = await waitingAgent(company);
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, cancelled.issueId));
    expect(await check(active)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 2 });
    await settle();
    await expectUntouched(paused.waiting);
    expect(dispatched.has(cancelled.waiting.id)).toBe(false);
  }, 60_000);

  it("sends one request and starts work once for simultaneous clicks", async () => {
    const company = await seedCompany();
    const first = await waitingAgent(company);
    const second = await waitingAgent(company);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    probe.before = () => gate;
    const other = heartbeatService(db);
    const clicks = [check(first), other.checkProviderLimit({ companyId: company.companyId, agentId: second.agentId, actor: company.actor }), check(first)];
    await expect.poll(() => probe.calls).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 300));
    release();
    const results = await Promise.all(clicks);
    expect(results.map(result => result.resumed)).toEqual([2, 2, 2]);
    expect(probe.calls).toBe(1);
    await settle();
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, company.companyId));
    expect(runs.filter(run => run.status === "succeeded").map(run => run.id).sort()).toEqual([first.waiting.id, second.waiting.id].sort());
  }, 60_000);

  it("keeps the limit of an account after another account of the agent is confirmed", async () => {
    const f = await waitingAgent(await seedCompany(), { env: { OPENAI_API_KEY: "account-a" } });
    await configure(f, { env: { OPENAI_API_KEY: "account-b" } });
    expect(await check(f)).toMatchObject({ outcome: "usage_available", resumed: 1 });
    await settle();
    expect(await read(f.waiting.id)).toMatchObject({ status: "succeeded" });

    await configure(f, { env: { OPENAI_API_KEY: "account-a" } });
    const back = await addTask(f);
    expect(back.waiting?.contextSnapshot).toMatchObject({ wakeReason: "provider_limit_retry" });
    await expectUntouched(back.waiting!);
  }, 60_000);

  it("resumes only the model that has usage and says what keeps waiting", async () => {
    const company = await seedCompany();
    const first = await waitingAgent(company, { model: "model-one" });
    const second = await waitingAgent(company, { model: "model-two" });
    probe.limited = setup => setup.model === "model-two";
    const result = await check(first);
    expect(result).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
    expect(result.message).toContain("model-two");
    expect(result.message).toContain("still reports a usage limit");
    expect([...probe.models].sort()).toEqual(["model-one", "model-two"]);
    await settle();
    expect(dispatched.has(first.waiting.id)).toBe(true);
    await expectUntouched(second.waiting);
  }, 60_000);

  it("sends one request for two agents that use the same account and model", async () => {
    const company = await seedCompany();
    const first = await waitingAgent(company, { model: "model-one" });
    const second = await waitingAgent(company, { model: "model-one" });
    expect(await check(first)).toMatchObject({ outcome: "usage_available", resumed: 2, keptWaiting: 0 });
    expect(probe.calls).toBe(1);
    await settle();
    expect(dispatched.has(first.waiting.id) && dispatched.has(second.waiting.id)).toBe(true);
  }, 60_000);

  it("checks the model that a task sets instead of the model of its agent", async () => {
    const f = await waitingAgent(await seedCompany(), { model: "model-one" });
    const override = { assigneeAdapterOverrides: { adapterConfig: { model: "model-two" } } };
    const task = await addTask(f, override);
    expect(task.waiting).toBeDefined();
    probe.limited = setup => setup.model === "model-one";
    expect(await check(task)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
    expect([...probe.models].sort()).toEqual(["model-one", "model-two"]);
    await settle();
    expect(dispatched.has(task.waiting!.id)).toBe(true);
    await expectUntouched(f.waiting);
    expect((await addTask(f)).waiting).toBeDefined();
    expect((await addTask(f, override)).waiting).toBeUndefined();
  }, 60_000);

  it("keeps a wait whose limit was saved without an account, and does not say that it resumed", async () => {
    const company = await seedCompany();
    const old = await seedAgent(company);
    await db.insert(heartbeatRuns).values({ companyId: old.companyId, agentId: old.agentId, ...limitFailure() });
    await wake(old);
    const waiting = (await scheduledRetry(old))!;
    const alone = await check(old);
    expect(alone).toMatchObject({ outcome: "check_failed", resumed: 0, keptWaiting: 1 });
    expect(alone.message).toContain("earlier version");
    expect(probe.calls).toBe(0);

    const current = await waitingAgent(company);
    const mixed = await check(current);
    expect(mixed).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
    expect(mixed.message).toContain("earlier version");
    await settle();
    await expectUntouched(waiting);
  }, 60_000);

  it("separates tasks whose project sets its own credential", async () => {
    const company = await seedCompany();
    const plain = await waitingAgent(company);
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId: company.companyId, name: "Own credential", env: { OPENAI_API_KEY: "project-account" } });
    const scoped = await waitingAgent(company, {}, { projectId });
    expect(await check(plain)).toMatchObject({ resumed: 1 });
    await settle();
    await expectUntouched(scoped.waiting);
  }, 60_000);

  it("completes a confirmed resume after a restart without another click, once for each task", async () => {
    const company = await seedCompany();
    const [first, interrupted, paused, cancelled, unconfirmed] = [await waitingAgent(company), await waitingAgent(company), await waitingAgent(company),
      await waitingAgent(company), await waitingAgent(company, { env: { OPENAI_API_KEY: "other-account" } })];
    const setPaused = (f: Fixture, value: boolean) => db.update(agents).set(value
      ? { status: "paused", lifecycleState: "paused", pauseReason: "manual" } : { status: "idle", lifecycleState: "ready", pauseReason: null }).where(eq(agents.id, f.agentId));
    for (const f of [interrupted, paused, cancelled]) await setPaused(f, true);
    expect(await check(first)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 3 });
    for (const f of [interrupted, cancelled]) await setPaused(f, false);
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, cancelled.issueId));
    await settle();
    await expectUntouched(interrupted.waiting);

    const restarted = heartbeatService(db);
    await restarted.resumeConfirmedProviderLimitWaits();
    await Promise.all([restarted.resumeConfirmedProviderLimitWaits(), heartbeat.resumeConfirmedProviderLimitWaits()]);
    await restarted.resumeQueuedRuns();
    await restarted.drainActiveRunExecutions();
    await settle();
    expect(probe.calls).toBe(1);
    const succeeded = (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, company.companyId), eq(heartbeatRuns.status, "succeeded")))).map(run => run.id);
    expect(succeeded.sort()).toEqual([first.waiting.id, interrupted.waiting.id].sort());
    await expectUntouched(paused.waiting);
    await expectUntouched(unconfirmed.waiting);
    expect(dispatched.has(cancelled.waiting.id)).toBe(false);
  }, 90_000);

  it("keeps the confirmation through a session reset and a configuration change", async () => {
    const f = await waitingAgent(await seedCompany(), { env: { OPENAI_API_KEY: "readable-credential" } });
    await check(f);
    await settle();
    const confirmation = async () => (await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, f.agentId)))[0]?.stateJson.providerUsageConfirmedAt;
    const saved = await confirmation();
    expect(Object.keys(saved as object)).toEqual([expect.stringMatching(/^v1:hmac-sha256:[0-9a-f]{64}:default$/)]);
    await heartbeat.resetRuntimeSession(f.agentId);
    expect(await confirmation()).toEqual(saved);
    await agentService(db).update(f.agentId, { adapterType: "claude_local" });
    expect(await confirmation()).toEqual(saved);
    expect(contexts.length).toBeGreaterThan(0);
    for (const context of contexts) expect(context).not.toHaveProperty("providerLimitIdentity");
  }, 60_000);
});
