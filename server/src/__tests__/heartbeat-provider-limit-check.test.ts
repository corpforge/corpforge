import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterEnvironmentCheck } from "@corpforge/adapter-utils";
import { agentRuntimeState, agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, environments, heartbeatRuns, issues, projects } from "@corpforge/db";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@corpforge/shared";
import { conflict } from "../errors.js";
import { findActiveServerAdapter, registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { agentService } from "../services/agents.js";
import { recordProviderUsageConfirmed } from "../services/agent-provider-rate-limits.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { environmentService } from "../services/environments.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { providerLimitIdentityKey, readProviderLimitIdentity } from "../services/provider-limit-identity.js";
import { secretService } from "../services/secrets.js";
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
  const modelVariables = { claude_local: "ANTHROPIC_MODEL", gemini_local: "GEMINI_MODEL", kimi_local: "KIMI_MODEL_NAME" } as const;
  type AdapterType = typeof adapterType | keyof typeof modelVariables;
  const adapterTypes: AdapterType[] = [adapterType, "claude_local", "gemini_local", "kimi_local"];
  const dispatched = new Set<string>();
  type Setup = { model: string | null; key: string | null };
  const probe = { checks: available, calls: 0, models: [] as Array<string | null>, keys: [] as Array<string | null>, before: async () => {}, limited: (_setup: Setup) => false };
  const provider = { resetAt: null as Date | null };
  const setupOf = (config: Record<string, unknown>): Setup => ({
    model: typeof config.model === "string" ? config.model
      : Object.values(modelVariables).map(name => (config.env as Record<string, unknown> | undefined)?.[name]).find((value): value is string => typeof value === "string") ?? null,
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
    for (const type of adapterTypes) registerServerAdapter({
      ...findActiveServerAdapter(type)!, type, supportsLocalAgentJwt: false,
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
        probe.keys.push(setup.key);
        await probe.before();
        const checks = probe.limited(setup) ? limited : probe.checks;
        return { adapterType: type, testedAt: new Date().toISOString(), checks,
          status: checks.some(check => check.level === "error") ? "fail" : checks.some(check => check.level === "warn") ? "warn" : "pass" };
      },
    });
  }, 60_000);

  beforeEach(() => {
    probe.checks = available;
    probe.calls = 0;
    probe.models = [];
    probe.keys = [];
    probe.before = async () => {};
    probe.limited = () => false;
    provider.resetAt = null;
  });

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(inArray(heartbeatRuns.status, ["scheduled_retry", "queued"]));
    await db.update(issues).set({ monitorNextCheckAt: null, executionPolicy: null });
    await db.update(agentRuntimeState).set({ stateJson: {} });
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    for (const type of adapterTypes) unregisterServerAdapter(type);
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

  async function seedAgent(company: Company, adapterConfig: Record<string, unknown> = {}, issue: Partial<typeof issues.$inferInsert> = {}, type: AdapterType = adapterType) {
    const agentId = randomUUID(), issueId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId: company.companyId, name: `Agent ${agentId.slice(0, 6)}`, adapterType: type, status: "idle", adapterConfig });
    await db.insert(issues).values({ id: issueId, companyId: company.companyId, title: "Limited work", status: "todo", assigneeAgentId: agentId, responsibleUserId: company.userId, ...issue });
    return { ...company, agentId, issueId };
  }
  type Fixture = Awaited<ReturnType<typeof seedAgent>>;

  async function wake(f: Fixture, manual = false) {
    await heartbeat.wakeup(f.agentId, { ...(manual ? { source: "on_demand", triggerDetail: "manual" } : { source: "automation", triggerDetail: "system" }), reason: "issue_assigned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    await heartbeat.drainActiveRunExecutions();
  }
  async function reachLimit(f: Fixture, resetAt = new Date(Date.now() + 5 * HOUR), issue: Partial<typeof issues.$inferInsert> = {}) {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Reached the limit", status: "todo", assigneeAgentId: f.agentId,
      responsibleUserId: f.userId, ...issue });
    provider.resetAt = resetAt;
    await wake({ ...f, issueId }, true);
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
  async function waitingAgent(company: Company, adapterConfig: Record<string, unknown> = {}, issue: Partial<typeof issues.$inferInsert> = {}, type: AdapterType = adapterType) {
    const f = await seedAgent(company, adapterConfig, issue, type);
    await reachLimit(f, undefined, issue.projectId ? { projectId: issue.projectId } : {});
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

  it("does not repeat the text of an unexpected refusal", async () => {
    const f = await waitingAgent(await seedCompany());
    probe.before = async () => { throw conflict("Private detail of another task"); };
    const result = await check(f);
    expect(result).toMatchObject({ outcome: "check_failed", resumed: 0 });
    expect(result.message).toContain("the test request did not finish");
    expect(result.message).not.toContain("Private detail");
    await expectUntouched(f.waiting);
  }, 60_000);

  describe("environment variables", () => {
    const variables = (name: string, value: string) => ({ [name]: { type: "plain" as const, value } });

    it("uses the variables of the local environment that work without a selected environment uses", async () => {
      const local = await environmentService(db).ensureLocalEnvironment();
      await db.update(environments).set({ envVars: variables("OPENAI_API_KEY", "local-environment-key") }).where(eq(environments.id, local.id));
      try {
        const f = await waitingAgent(await seedCompany());
        expect(await check(f)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 0 });
        expect(probe.keys).toEqual(["local-environment-key"]);
        await settle();
        expect(dispatched.has(f.waiting.id)).toBe(true);
      } finally {
        await db.update(environments).set({ envVars: {} }).where(eq(environments.id, local.id));
      }
    }, 60_000);

    it("confirms the model that the request used when the environment changes during the request", async () => {
      const local = await environmentService(db).ensureLocalEnvironment();
      const setModel = (model: string) => db.update(environments).set({ envVars: variables("ANTHROPIC_MODEL", model) }).where(eq(environments.id, local.id));
      await setModel("model-one");
      try {
        const f = await waitingAgent(await seedCompany(), {}, {}, "claude_local");
        probe.checks = [{ code: "claude_hello_probe_passed", level: "info", message: "Passed" }];
        probe.before = async () => { await setModel("model-two"); };
        expect(await check(f)).toMatchObject({ outcome: "usage_available", resumed: 0 });
        expect(probe.models).toEqual(["model-one"]);
        await expectUntouched(f.waiting);
      } finally {
        await db.update(environments).set({ envVars: {} }).where(eq(environments.id, local.id));
      }
    }, 60_000);
  });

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
    expect(await check(active)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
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

  it.each(["done", "cancelled"] as const)("sends no request for a task that is %s while an earlier model is checked", async status => {
    const company = await seedCompany();
    const first = await waitingAgent(company, { model: "model-one" });
    const closed = await waitingAgent(company, { model: "model-two" });
    const alsoClosed = await waitingAgent(company, { model: "model-three" });
    const open = await waitingAgent(company, { model: "model-three" });
    probe.before = async () => {
      if (probe.calls === 1) await db.update(issues).set({ status }).where(inArray(issues.id, [closed.issueId, alsoClosed.issueId]));
    };
    expect(await check(first)).toMatchObject({ outcome: "usage_available", resumed: 2, keptWaiting: 0 });
    expect(probe.models).toEqual(["model-one", "model-three"]);
    await settle();
    expect(dispatched.has(open.waiting.id)).toBe(true);
    expect(dispatched.has(closed.waiting.id) || dispatched.has(alsoClosed.waiting.id)).toBe(false);
  }, 90_000);

  it("does not count as waiting a task that changed its model and resumed with the later model", async () => {
    const company = await seedCompany();
    const first = await waitingAgent(company, { model: "model-zero" });
    await waitingAgent(company, { model: "model-one" });
    const moved = await waitingAgent(company, { model: "model-one" });
    await waitingAgent(company, { model: "model-two" });
    probe.before = async () => { if (probe.calls === 1) await configure(moved, { model: "model-two" }); };
    const result = await check(first);
    expect(probe.models).toEqual(["model-zero", "model-one", "model-two"]);
    expect(result).toMatchObject({ outcome: "usage_available", resumed: 4, keptWaiting: 0 });
    expect(result.message).not.toContain("waiting because");
    await settle();
    expect(dispatched.has(moved.waiting.id)).toBe(true);
  }, 90_000);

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
    expect(await check(scoped)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 0 });
    expect(probe.keys.at(-1)).toBe("project-account");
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
    await whileListening(restarted, async () => {});
    await Promise.all([whileListening(restarted, async () => {}), whileListening(heartbeat, async () => {})]);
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

  async function confirmedButNotResumed(company: Company) {
    const [first, interrupted] = [await waitingAgent(company), await waitingAgent(company)];
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", pauseReason: "manual" }).where(eq(agents.id, interrupted.agentId));
    expect(await check(first)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
    await settle();
    await db.update(agents).set({ status: "idle", lifecycleState: "ready", pauseReason: null }).where(eq(agents.id, interrupted.agentId));
    return interrupted;
  }

  async function whileListening(service: ReturnType<typeof heartbeatService>, work: (errors: unknown[]) => Promise<void>) {
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true, onError: error => { errors.push(error); } });
    try {
      await service.registerProviderLimitConfirmationWork(coordinator, () => true).ready;
      await work(errors);
    } finally {
      await coordinator.stop();
      await service.drainActiveRunExecutions();
    }
  }

  it("completes a confirmed resume when a drain that was active at startup ends", async () => {
    const interrupted = await confirmedButNotResumed(await seedCompany());
    heartbeat.startTaskDrain();
    try {
      await whileListening(heartbeatService(db), async errors => {
        await expectUntouched(interrupted.waiting);
        heartbeat.stopTaskDrain();
        await expect.poll(async () => (await read(interrupted.waiting.id)).status, { timeout: 10_000 }).not.toBe("scheduled_retry");
        expect(errors).toEqual([]);
      });
    } finally { heartbeat.stopTaskDrain(); }
    expect(probe.calls).toBe(1);
  }, 60_000);

  it("resumes the waits of a confirmation that was saved without a completed resume", async () => {
    const f = await waitingAgent(await seedCompany());
    const [source] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.errorCode, "provider_quota")));
    const identityKey = providerLimitIdentityKey(readProviderLimitIdentity(source!.contextSnapshot?.providerLimitIdentity))!;
    expect(identityKey).toEqual(expect.any(String));
    await whileListening(heartbeatService(db), async errors => {
      await expectUntouched(f.waiting);
      await recordProviderUsageConfirmed(db, { companyId: f.companyId, agentIds: [f.agentId], identityKey, confirmedAt: new Date() });
      await expect.poll(async () => (await read(f.waiting.id)).status, { timeout: 10_000 }).not.toBe("scheduled_retry");
      expect(errors).toEqual([]);
    });
    expect(probe.calls).toBe(0);
  }, 60_000);

  it("tries a failed resume again when the check of a later model stops", async () => {
    const company = await seedCompany();
    const [first, second] = [await waitingAgent(company, { model: "model-one" }), await waitingAgent(company, { model: "model-two" })];
    const refuse = (name: string, table: string, condition: string) => db.execute(sql.raw(`create function ${name}() returns trigger language plpgsql as $$
      begin if ${condition} then raise exception 'database unavailable'; end if; return new; end $$;
      create trigger ${name} before update on ${table} for each row execute function ${name}();`));
    const allow = (name: string) => db.execute(sql.raw(`drop function if exists ${name}() cascade`));
    probe.before = async () => { if (probe.calls === 2) await refuse("refuse_confirmation", "agent_runtime_state", `new.agent_id = '${second.agentId}'`); };
    await refuse("refuse_resume", "heartbeat_runs", `new.id = '${first.waiting.id}'`);
    try {
      await whileListening(heartbeatService(db), async errors => {
        const result = await check(first);
        expect(result).toMatchObject({ outcome: "usage_available", resumed: 0, keptWaiting: 2 });
        expect(result.message).toContain("could not save the result of the check for model-two");
        expect(probe.calls).toBe(2);
        await expect.poll(() => errors.length, { timeout: 15_000 }).toBeGreaterThan(0);
        await expectUntouched(first.waiting);
      });
      await allow("refuse_resume");
      await whileListening(heartbeatService(db), async () => {
        await expect.poll(async () => (await read(first.waiting.id)).status, { timeout: 15_000 }).not.toBe("scheduled_retry");
      });
    } finally {
      await allow("refuse_resume");
      await allow("refuse_confirmation");
    }
  }, 60_000);

  it("keeps the count of the resumed work when a later model cannot be confirmed", async () => {
    const company = await seedCompany();
    const [first, second] = [await waitingAgent(company, { model: "model-one" }), await waitingAgent(company, { model: "model-two" })];
    probe.before = async () => {
      if (probe.calls === 2) await db.execute(sql.raw(`create function refuse_second() returns trigger language plpgsql as $$
        begin if new.agent_id = '${second.agentId}' then raise exception 'database unavailable'; end if; return new; end $$;
        create trigger refuse_second before update on agent_runtime_state for each row execute function refuse_second();`));
    };
    try {
      expect(await check(first)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
    } finally { await db.execute(sql.raw("drop function if exists refuse_second() cascade")); }
    await settle();
    expect(dispatched.has(first.waiting.id)).toBe(true);
    await expectUntouched(second.waiting);
  }, 60_000);

  it("does not start work whose model changes after the confirmation", async () => {
    const f = await waitingAgent(await seedCompany(), { model: "model-one" });
    await duringDatabaseWork("agent_runtime_state", "update", `update agents set adapter_config = '{"model":"model-two"}' where id = '${f.agentId}';`, async () => {
      expect(await check(f)).toMatchObject({ outcome: "usage_available", resumed: 0, keptWaiting: 1 });
    });
    await expectUntouched(f.waiting);
  }, 60_000);

  it("completes only the confirmed resumes that a worktree may run", async () => {
    const runtimeEnv = { ...process.env, CORPFORGE_IN_WORKTREE: "true", CORPFORGE_INSTANCE_ID: "limit-check" };
    const allowRunsSince = async (now: Date) => {
      const settings = instanceSettingsService(db, { runtimeEnv, now: () => now });
      await settings.updateExperimental({ enableWorktreeRunExecution: false });
      await settings.updateExperimental({ enableWorktreeRunExecution: true });
    };
    const interrupted = await confirmedButNotResumed(await seedCompany());
    try {
      await whileListening(heartbeatService(db, { runtimeEnv }), async () => {});
      await expectUntouched(interrupted.waiting);
      await allowRunsSince(new Date());
      await whileListening(heartbeatService(db, { runtimeEnv }), async () => {});
      await expectUntouched(interrupted.waiting);
      await allowRunsSince(new Date(Date.now() - 24 * HOUR));
      await whileListening(heartbeatService(db, { runtimeEnv }), async errors => { expect(errors).toEqual([]); });
      expect((await read(interrupted.waiting.id)).status).not.toBe("scheduled_retry");
    } finally {
      await instanceSettingsService(db, { runtimeEnv }).updateExperimental({ enableWorktreeRunExecution: false });
    }
  }, 60_000);

  async function duringDatabaseWork(table: string, event: string, body: string, work: () => Promise<void>) {
    const name = `limit_${randomUUID().replaceAll("-", "")}`;
    await db.execute(sql.raw(`create function ${name}() returns trigger language plpgsql as $$ begin ${body} return null; end $$`));
    await db.execute(sql.raw(`create trigger ${name} after ${event} on ${table} for each statement execute function ${name}()`));
    try { await work(); } finally {
      await db.execute(sql.raw(`drop trigger ${name} on ${table}`));
      await db.execute(sql.raw(`drop function ${name}()`));
    }
  }

  it.each([
    ["is running", { status: "running" }, 0, 1],
    ["has finished", { status: "succeeded" }, 0, 1],
    ["finished before the check", { status: "failed" }, HOUR, 0],
    ["was running before the check", { status: "running" }, HOUR, 0],
  ])("counts a claimed quota monitor only for the run that the claim started: its run %s", async (_name, run, age, resumed) => {
    const company = await seedCompany();
    const f = await seedAgent(company);
    const resetAt = new Date(Date.now() + 4 * HOUR);
    const { providerLimitIdentity } = (await reachLimit(f, resetAt)).contextSnapshot!;
    const sourceRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId: f.companyId, agentId: f.agentId, ...limitFailure(resetAt),
      scopeKind: "issue", issueId: f.issueId, responsibleUserId: f.userId, contextSnapshot: { issueId: f.issueId, providerLimitIdentity } });
    await db.update(issues).set({ status: "in_progress", monitorNextCheckAt: resetAt, executionPolicy: { mode: "normal", commentRequired: true, stages: [],
      monitor: { nextCheckAt: resetAt.toISOString(), notes: null, scheduledBy: "assignee", kind: "external_service",
        serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId, recoveryPolicy: "wake_owner" } } }).where(eq(issues.id, f.issueId));
    probe.before = async () => {
      await db.update(issues).set({ monitorWakeRequestedAt: new Date() }).where(eq(issues.id, f.issueId));
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, ...run,
        createdAt: new Date(Date.now() - age), startedAt: new Date(Date.now() - age),
        invocationSource: "automation", triggerDetail: "system", retryOfRunId: sourceRunId, responsibleUserId: f.userId, contextSnapshot: { issueId: f.issueId } });
    };
    try {
      expect(await check(f)).toMatchObject({ outcome: "usage_available", resumed, keptWaiting: 1 - resumed });
    } finally {
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.retryOfRunId, sourceRunId));
    }
  }, 60_000);

  it("does not start a monitor that replaced the confirmed one", async () => {
    const company = await seedCompany();
    const f = await seedAgent(company);
    const resetAt = new Date(Date.now() + 4 * HOUR);
    const { providerLimitIdentity } = (await reachLimit(f, resetAt)).contextSnapshot!;
    const sourceRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId: f.companyId, agentId: f.agentId, ...limitFailure(resetAt),
      scopeKind: "issue", issueId: f.issueId, responsibleUserId: f.userId, contextSnapshot: { issueId: f.issueId, providerLimitIdentity } });
    await db.update(issues).set({ status: "in_progress", monitorNextCheckAt: resetAt, executionPolicy: { mode: "normal", commentRequired: true, stages: [],
      monitor: { nextCheckAt: resetAt.toISOString(), notes: null, scheduledBy: "assignee", kind: "external_service",
        serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: sourceRunId, recoveryPolicy: "wake_owner" } } }).where(eq(issues.id, f.issueId));
    const [earlierRetry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "scheduled_retry",
      createdAt: new Date(Date.now() - HOUR), invocationSource: "automation", triggerDetail: "system", retryOfRunId: sourceRunId,
      scheduledRetryAt: resetAt, scheduledRetryAttempt: 1, scheduledRetryReason: "transient_failure",
      scopeKind: "issue", issueId: f.issueId, responsibleUserId: f.userId, contextSnapshot: { issueId: f.issueId } }).returning();
    const wakes = async () => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId))).length;
    const before = await wakes();
    await duringDatabaseWork("agent_runtime_state", "update", `update issues set execution_policy = jsonb_set(jsonb_set(execution_policy,
      '{monitor,serviceName}', '"github"'), '{monitor,externalRef}', '"another-check"') where id = '${f.issueId}';`, async () => {
      expect(await check(f)).toMatchObject({ outcome: "usage_available", resumed: 0, keptWaiting: 1 });
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue).toMatchObject({ monitorNextCheckAt: resetAt, monitorWakeRequestedAt: null, executionPolicy: { monitor: { serviceName: "github" } } });
    expect(await wakes()).toBe(before);
    await expectUntouched(earlierRetry!);
  }, 60_000);

  it("keeps a confirmation that is saved while the session resets", async () => {
    const f = await waitingAgent(await seedCompany());
    await recordProviderUsageConfirmed(db, { companyId: f.companyId, agentIds: [f.agentId], identityKey: "account-a:default", confirmedAt: new Date() });
    await duringDatabaseWork("agent_task_sessions", "delete", `update agent_runtime_state set state_json = state_json
      || '{"providerUsageConfirmedAt":{"account-b:default":"2026-12-27T00:00:00.000Z"},"sessionScratch":true}'::jsonb where agent_id = '${f.agentId}';`, async () => {
      await heartbeat.resetRuntimeSession(f.agentId);
    });
    const [state] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, f.agentId));
    expect(state!.stateJson).toEqual({ providerUsageConfirmedAt: { "account-b:default": "2026-12-27T00:00:00.000Z" } });
  }, 60_000);

  describe("credentials that change", () => {
    const createSecret = (company: Company, value: string) => secretService(db).create(company.companyId, { name: `Key ${randomUUID()}`, provider: "local_encrypted", value });
    const secretRef = (secretId: string, version?: number) => ({ env: { OPENAI_API_KEY: { type: "secret_ref", secretId, ...(version ? { version } : {}) } } });
    async function secretAgent(company: Company, config: Record<string, unknown>, type: AdapterType = adapterType) {
      const f = await seedAgent(company, {}, {}, type);
      await configure(f, config);
      return f;
    }
    async function limitedAgent(company: Company, config: Record<string, unknown>, type: AdapterType = adapterType) {
      const f = await secretAgent(company, config, type);
      await reachLimit(f);
      await wake(f);
      const waiting = await scheduledRetry(f);
      expect(waiting?.contextSnapshot).toMatchObject({ wakeReason: "provider_limit_retry" });
      return { ...f, waiting: waiting! };
    }

    it("checks another task that keeps the old version of a secret that rotated before the request", async () => {
      const company = await seedCompany();
      const secret = await createSecret(company, "version-one");
      const first = await limitedAgent(company, { model: "model-one", ...secretRef(secret.id) });
      const second = await limitedAgent(company, { model: "model-two", ...secretRef(secret.id) });
      const pinned = await limitedAgent(company, { model: "model-two", ...secretRef(secret.id, 1) });
      probe.before = async () => { if (probe.calls === 1) await secretService(db).rotate(secret.id, { value: "version-two" }); };
      const result = await check(first);
      expect(probe.keys).toEqual(["version-one", "version-one"]);
      expect(probe.models).toEqual(["model-one", "model-two"]);
      expect(result).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
      expect(result.message).toContain("1 task keeps waiting because CorpForge could not check the usage limit for model-two: the agent's account or model changed during the check.");
      await settle();
      expect(dispatched.has(pinned.waiting.id)).toBe(true);
      await expectUntouched(second.waiting);
    }, 90_000);

    it("sends no request when the model changes while the test is prepared", async () => {
      const company = await seedCompany();
      const secret = await createSecret(company, "version-one");
      const local = await environmentService(db).ensureLocalEnvironment();
      const f = await limitedAgent(company, secretRef(secret.id), "claude_local");
      try {
        await duringDatabaseWork("secret_access_events", "insert", `update environments set env_vars =
          '{"ANTHROPIC_MODEL":{"type":"plain","value":"model-two"}}'::jsonb where id = '${local.id}';`, async () => {
          const result = await check(f);
          expect(result).toMatchObject({ outcome: "check_failed", resumed: 0, keptWaiting: 1 });
          expect(result.message).toContain("the agent's account or model changed during the check");
        });
        expect(probe.calls).toBe(0);
        await expectUntouched(f.waiting);
      } finally {
        await db.update(environments).set({ envVars: {} }).where(eq(environments.id, local.id));
      }
    }, 90_000);

    it("sends no request when the agent gets another model while the test is prepared", async () => {
      const company = await seedCompany();
      const secret = await createSecret(company, "version-one");
      const f = await limitedAgent(company, { model: "model-one", ...secretRef(secret.id) });
      await duringDatabaseWork("secret_access_events", "insert", `update agents set adapter_config =
        jsonb_set(adapter_config, '{model}', '"model-two"') where id = '${f.agentId}';`, async () => {
        const result = await check(f);
        expect(result).toMatchObject({ outcome: "check_failed", resumed: 0, keptWaiting: 1 });
        expect(result.message).toContain("the agent's account or model changed during the check");
      });
      expect(probe.calls).toBe(0);
      await expectUntouched(f.waiting);
    }, 90_000);

    it("sends no request when the task closes while the test is prepared", async () => {
      const company = await seedCompany();
      const secret = await createSecret(company, "version-one");
      const f = await limitedAgent(company, secretRef(secret.id));
      await duringDatabaseWork("secret_access_events", "insert", `update issues set status = 'cancelled' where id = '${f.issueId}';`, async () => {
        expect(await check(f)).toMatchObject({ outcome: "nothing_waiting", resumed: 0, keptWaiting: 0 });
      });
      expect(probe.calls).toBe(0);
    }, 90_000);

    it("sends no request when every task of a model changed its account", async () => {
      const company = await seedCompany();
      const secret = await createSecret(company, "version-one");
      const first = await limitedAgent(company, { model: "model-one", ...secretRef(secret.id) });
      const others = [await limitedAgent(company, { model: "model-two", ...secretRef(secret.id) }),
        await limitedAgent(company, { model: "model-two", ...secretRef(secret.id) })];
      probe.before = async () => { await secretService(db).rotate(secret.id, { value: "version-two" }); };
      const result = await check(first);
      expect(probe.keys).toEqual(["version-one"]);
      expect(result).toMatchObject({ outcome: "usage_available", resumed: 0, keptWaiting: 2 });
      await settle();
      for (const other of others) await expectUntouched(other.waiting);
    }, 90_000);

    it("confirms a secret that did not change and a secret with a fixed version", async () => {
      const company = await seedCompany();
      const secret = await createSecret(company, "version-one");
      const latest = await limitedAgent(company, secretRef(secret.id));
      const pinned = await limitedAgent(company, secretRef(secret.id, 1));
      expect(await check(latest)).toMatchObject({ outcome: "usage_available", resumed: 2, keptWaiting: 0 });
      expect(probe.keys).toEqual(["version-one"]);
      await settle();
      expect(dispatched.has(latest.waiting.id) && dispatched.has(pinned.waiting.id)).toBe(true);
    }, 90_000);

    it("checks another task that keeps the old default account after the person changes it", async () => {
      const company = await seedCompany();
      const connections = aiConnectionService(db);
      const connect = (name: string) => connections.save(company.companyId, company.userId, { provider: "openai", method: "api_key",
        ownership: "personal", name, apiKey: `fixture-${name}`, agentIds: [], allAgents: true }, `fixture-${name}-${company.companyId}`);
      const [account, other] = [await connect("one"), await connect("two")];
      await connections.setDefault(company.companyId, company.userId, account.grantId);
      const managed = async (model: string, aiConnection: Record<string, unknown>) => {
        const f = await seedAgent(company, { model });
        await db.update(agents).set({ runtimeConfig: { aiConnection: { provider: "openai", method: "api_key", ...aiConnection } } }).where(eq(agents.id, f.agentId));
        await reachLimit(f);
        await wake(f);
        return { ...f, waiting: (await scheduledRetry(f))! };
      };
      const verified = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
      try {
        const first = await managed("model-one", { mode: "responsible_user" });
        const second = await managed("model-two", { mode: "responsible_user" });
        const fixed = await managed("model-two", { mode: "delegated", connectionId: account.connectionId, grantId: account.grantId });
        probe.before = async () => { if (probe.calls === 1) await connections.setDefault(company.companyId, company.userId, other.grantId); };
        const result = await check(first);
        expect(probe.keys).toEqual([`fixture-one-${company.companyId}`, `fixture-one-${company.companyId}`]);
        expect(result).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
        expect(result.message).toContain("the agent's account or model changed during the check");
        await settle();
        expect(dispatched.has(fixed.waiting.id)).toBe(true);
        await expectUntouched(second.waiting);
      } finally { verified.mockRestore(); }
    }, 90_000);

    it("records the version of the secret that the run used", async () => {
      const company = await seedCompany();
      const secret = await createSecret(company, "version-one");
      const pinned = await reachLimit(await secretAgent(company, secretRef(secret.id, 1)));
      const latest = await secretAgent(company, secretRef(secret.id));
      let recorded: unknown;
      await duringDatabaseWork("secret_access_events", "insert", `update company_secrets set latest_version = 2 where id = '${secret.id}';`, async () => {
        recorded = (await reachLimit(latest)).contextSnapshot?.providerLimitIdentity;
      });
      expect(recorded).toEqual(pinned.contextSnapshot?.providerLimitIdentity);
    }, 60_000);
  });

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

  it("clears a limit with a known account and model only after a success of that account and model", async () => {
    const f = await waitingAgent(await seedCompany(), { model: "model-one" });
    const [limitedRun] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.errorCode, "provider_quota")));
    const succeed = (contextSnapshot: Record<string, unknown>) => db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      invocationSource: "automation", triggerDetail: "system", status: "succeeded", startedAt: new Date(), finishedAt: new Date(), contextSnapshot });

    await succeed({});
    expect((await addTask(f)).waiting?.contextSnapshot).toMatchObject({ wakeReason: "provider_limit_retry" });
    await expectUntouched(f.waiting);

    await succeed({ providerLimitIdentity: limitedRun!.contextSnapshot?.providerLimitIdentity });
    expect((await addTask(f)).waiting).toBeUndefined();
  }, 60_000);

  it("keeps clearing a limit that was saved without an account after any success", async () => {
    const f = await seedAgent(await seedCompany());
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, ...limitFailure() });
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "succeeded", startedAt: new Date(), finishedAt: new Date() });
    await wake(f);
    expect(await scheduledRetry(f)).toBeUndefined();
  }, 60_000);

  describe.each(Object.entries(modelVariables) as Array<[keyof typeof modelVariables, string]>)("%s with the model in %s", (type, variable) => {
    it("resumes only the agent whose model was confirmed", async () => {
      const company = await seedCompany();
      const first = await waitingAgent(company, { env: { [variable]: "model-one" } }, {}, type);
      const second = await waitingAgent(company, { env: { [variable]: "model-two" } }, {}, type);
      const explicit = await waitingAgent(company, { model: "model-one" }, {}, type);
      probe.limited = setup => setup.model === "model-two";
      const result = await check(first);
      expect(result).toMatchObject({ outcome: "usage_available", resumed: 2, keptWaiting: 1 });
      expect(result.message).toContain("model-two");
      expect([...probe.models].sort()).toEqual(["model-one", "model-two"]);
      await settle();
      expect(dispatched.has(first.waiting.id) && dispatched.has(explicit.waiting.id)).toBe(true);
      await expectUntouched(second.waiting);
    }, 90_000);

    it("uses the model of the project", async () => {
      const company = await seedCompany();
      const plain = await waitingAgent(company, { env: { [variable]: "model-one" } }, {}, type);
      const projectId = randomUUID();
      await db.insert(projects).values({ id: projectId, companyId: company.companyId, name: "Own model", env: { [variable]: "model-two" } });
      const scoped = await waitingAgent(company, { env: { [variable]: "model-one" } }, { projectId }, type);
      probe.limited = setup => setup.model === "model-two";
      expect(await check(plain)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 1 });
      expect([...probe.models].sort()).toEqual(["model-one", "model-two"]);
      await settle();
      await expectUntouched(scoped.waiting);
      probe.limited = () => false;
      expect(await check(scoped)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 0 });
      expect(probe.models.at(-1)).toBe("model-two");
    }, 90_000);
  });

  describe("with the scheduler listening", () => {
    let coordinator: ReturnType<typeof createDeliveryWorkCoordinator>;
    const errors: unknown[] = [];
    beforeEach(async () => {
      errors.length = 0;
      coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true, onError: error => { errors.push(error); } });
      await heartbeat.registerRunDispatchWork(coordinator, () => true).ready;
    });
    afterEach(async () => {
      await coordinator.stop();
      await heartbeat.drainActiveRunExecutions();
      expect(errors).toEqual([]);
    });

    it("counts the tasks of an account that start while the scheduler runs", async () => {
      const company = await seedCompany();
      const first = await waitingAgent(company), second = await waitingAgent(company);
      expect(await check(first)).toMatchObject({ outcome: "usage_available", resumed: 2, keptWaiting: 0 });
      await expect.poll(() => [first, second].every(f => dispatched.has(f.waiting.id)), { timeout: 20_000 }).toBe(true);
    }, 60_000);

    const rounds = [1, 2, 3].flatMap(round => [[1, "1 task", round], [2, "2 tasks", round]] as Array<[number, string, number]>);
    it.each(rounds)("counts %i that the scheduler promotes before the check does (%s, round %i)", async (count, label) => {
      const company = await seedCompany();
      const tasks = [await waitingAgent(company)];
      while (tasks.length < count) tasks.push(await waitingAgent(company));
      const waitingIds = new Set(tasks.map(task => task.waiting.id));
      const start = db.transaction.bind(db);
      const promotedFirst = new Set<string>();
      const spy = vi.spyOn(db, "transaction").mockImplementation((async (...input: Parameters<typeof start>) => {
        const result = await start(...input);
        const id = (result as { id?: string } | null)?.id;
        if (id && waitingIds.has(id) && !promotedFirst.has(id)) {
          promotedFirst.add(id);
          await expect.poll(async () => (await read(id)).status, { timeout: 20_000 }).not.toBe("scheduled_retry");
        }
        return result;
      }) as typeof db.transaction);
      try {
        const result = await check(tasks[0]!);
        expect(result).toMatchObject({ outcome: "usage_available", resumed: count, keptWaiting: 0 });
        expect(result.message).toBe(`Usage is available. CorpForge resumed ${label} that waited for this account.`);
      } finally {
        spy.mockRestore();
      }
      expect(promotedFirst).toEqual(waitingIds);
      await expect.poll(() => [...waitingIds].every(id => dispatched.has(id)), { timeout: 20_000 }).toBe(true);
    }, 60_000);
  });

  describe("the account that reported the limit", () => {
    const changeEngine = (f: Fixture, adapterConfig: Record<string, unknown> = {}) =>
      agentService(db).update(f.agentId, { adapterType: "claude_local", adapterConfig });
    const started = async (f: Fixture) => (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${f.issueId}`))).filter(run => dispatched.has(run.id));
    const expectStartedOnce = async (f: Fixture) => {
      await expect.poll(async () => { await settle(); return (await started(f)).length; }, { timeout: 15_000 }).toBe(1);
      await settle();
      expect(await started(f)).toHaveLength(1);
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
  });

  it("does not say that it resumed tasks when a control stopped them all", async () => {
    const f = await waitingAgent(await seedCompany());
    await db.update(agents).set({ status: "paused", lifecycleState: "paused", pauseReason: "manual" }).where(eq(agents.id, f.agentId));
    const result = await check(f);
    expect(result).toMatchObject({ outcome: "usage_available", resumed: 0, keptWaiting: 1 });
    expect(result.message).toBe("Usage is available. 1 task did not start because another control still applies.");
    await expectUntouched(f.waiting);
  }, 60_000);

  it.each(["cancelled", "done"] as const)("ignores the pending retry of a %s task", async status => {
    const company = await seedCompany();
    const ended = await waitingAgent(company);
    await db.update(issues).set({ status }).where(eq(issues.id, ended.issueId));
    expect(await check(ended)).toMatchObject({ outcome: "nothing_waiting", resumed: 0, keptWaiting: 0 });
    expect(await heartbeat.checkProviderLimit({ companyId: company.companyId, agentId: ended.agentId, actor: company.actor }))
      .toMatchObject({ outcome: "nothing_waiting" });
    expect(await heartbeat.agentProviderLimitWait(company.companyId, ended.agentId)).toEqual({ waiting: 0, resetAt: null });
    expect(probe.calls).toBe(0);
    const active = await waitingAgent(company);
    expect(await check(active)).toMatchObject({ outcome: "usage_available", resumed: 1, keptWaiting: 0 });
    await settle();
    expect(dispatched.has(ended.waiting.id)).toBe(false);
  }, 60_000);
});
