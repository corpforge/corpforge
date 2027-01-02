import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import type { AdapterEnvironmentCheck } from "@corpforge/adapter-utils";
import { agentRuntimeState, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@corpforge/db";
import { findActiveServerAdapter, registerServerAdapter, unregisterServerAdapter } from "../../adapters/index.js";
import { agentService } from "../../services/agents.js";
import { createDeliveryWorkCoordinator } from "../../services/delivery-work-coordinator.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { startRecoveryPostgres } from "./recovery-postgres.js";

export const HOUR = 60 * 60_000;
export const available: AdapterEnvironmentCheck[] = [{ code: "codex_hello_probe_passed", level: "info", message: "Codex hello probe succeeded." }];
export const limited: AdapterEnvironmentCheck[] = [{ code: "codex_hello_probe_usage_limited", level: "warn", usageLimited: true, message: "Limited" }];
export const adapterType = "codex_local";
export const modelVariables = { claude_local: "ANTHROPIC_MODEL", gemini_local: "GEMINI_MODEL", kimi_local: "KIMI_MODEL_NAME" } as const;
export type AdapterType = typeof adapterType | keyof typeof modelVariables;
export type ProviderLimitCompany = { companyId: string; userId: string; actor: { actorType: "user"; actorId: string } };
export type ProviderLimitAgent = ProviderLimitCompany & { agentId: string; issueId: string };

export function useProviderLimitFixture(name: string) {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterTypes: AdapterType[] = [adapterType, "claude_local", "gemini_local", "kimi_local"];
  const dispatched = new Set<string>();
  const executions: string[] = [];
  type Setup = { model: string | null; key: string | null };
  const probe = { checks: available, calls: 0, models: [] as Array<string | null>, keys: [] as Array<string | null>, before: async () => {}, limited: (_setup: Setup) => false };
  const provider = { resetAt: null as Date | null, during: async (_runId: string) => {} };
  const setupOf = (config: Record<string, unknown>): Setup => ({
    model: typeof config.model === "string" ? config.model
      : Object.values(modelVariables).map(name => (config.env as Record<string, unknown> | undefined)?.[name]).find((value): value is string => typeof value === "string") ?? null,
    key: String((config.env as Record<string, unknown> | undefined)?.OPENAI_API_KEY ?? "") || null,
  });
  const contexts: Array<Record<string, unknown>> = [];
  const oldHome = process.env.CORPFORGE_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres(`heartbeat-${name}-`);
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), `corpforge-${name}-`));
    process.env.CORPFORGE_HOME = home;
    heartbeat = heartbeatService(db);
    for (const type of adapterTypes) registerServerAdapter({
      ...findActiveServerAdapter(type)!, type, supportsLocalAgentJwt: false,
      execute: async input => {
        contexts.push(input.context);
        executions.push(input.runId);
        await provider.during(input.runId);
        if (provider.resetAt) {
          return { exitCode: 1, signal: null, timedOut: false, errorCode: "provider_quota", errorFamily: "provider_quota",
            errorMessage: "Usage limit reached", retryNotBefore: provider.resetAt.toISOString() };
        }
        dispatched.add(input.runId);
        if (input.context.issueId) await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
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
    provider.during = async () => {};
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

  async function addPerson({ companyId }: { companyId: string }) {
    const userId = `check-user-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Check user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    return userId;
  }
  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Check fixture", issuePrefix: `C${companyId.slice(0, 6)}` });
    const userId = await addPerson({ companyId });
    return { companyId, userId, actor: { actorType: "user" as const, actorId: userId } };
  }
  type Company = ProviderLimitCompany;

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
  type Fixture = ProviderLimitAgent;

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

  return {
    get db() { return db; },
    get heartbeat() { return heartbeat; },
    dispatched, executions, probe, provider, contexts, seedCompany, addPerson, limitFailure, seedAgent, wake, reachLimit, addTask, configure, scheduledRetry,
    waitingAgent, check, settle, read, expectUntouched, whileListening,
  };
}
