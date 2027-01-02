import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  chatConversations,
  chatEndpoints,
  companies,
  completionContracts,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  toolApplications,
  toolConnections,
} from "@corpforge/db";
import type {
  ControlPlanePort,
  NativeExecutionInputV1,
  PrpEvent,
} from "@corpforge/corpforge-runner";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";

const provider = vi.hoisted(() => ({ execute: vi.fn() }));
const taskRetry = vi.hoisted(() => ({ busy: false }));
vi.mock("../task-retry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../task-retry.js")>();
  const { conflict } = await import("../../errors.js");
  return { ...actual, requestTaskRetry: async (input: Parameters<typeof actual.requestTaskRetry>[0]) => {
    if (taskRetry.busy) throw conflict("Retry is busy.", { code: "task_retry_busy", retryable: true });
    return actual.requestTaskRetry(input);
  } };
});
vi.mock("../../vendor/corpforge-runner/index.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../vendor/corpforge-runner/index.js")
  >()),
  executeNativeSession: provider.execute,
}));

import { executeCorpforgeNativeSession } from "./native-session-executor.js";
import { buildNativeCompletionContract } from "./completion-contracts.js";
import { CorpforgeControlPlanePort } from "./corpforge-control-plane-port.js";
import { prepareNativeHeartbeatRun } from "./prepare-native-run.js";
import { resumePausedAgent } from "../../__tests__/helpers/agent-pause.js";
import { agentService } from "../agents.js";
import { PROVIDER_LIMIT_ACCOUNT_CHANGED_KEY_PREFIX, PROVIDER_LIMIT_CONFIRMED_KEY_PREFIX, PROVIDER_LIMIT_RESUME_KEY_PREFIX, PROVIDER_LIMIT_RESUME_MAX_WAIT_MS, registerProviderLimitResumeWork, requestProviderLimitResumeRetry } from "./provider-limit-resume.js";
import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { registerServerAdapter, unregisterServerAdapter } from "../../adapters/index.js";
import { heartbeatService } from "../heartbeat.js";
import { resolveTaskProvider } from "../provider-account.js";
import type { ProviderLimitIdentity } from "../provider-limit-identity.js";
import { createProviderLimitCheck } from "../heartbeat/provider-limit-check.js";
import type { AdapterEnvironmentCheck } from "@corpforge/adapter-utils";

describe("native provider capacity failure persistence", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase(
      "native-provider-capacity-",
    );
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Native capacity regression",
      issuePrefix: "NPC",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Native capacity agent",
      status: "active",
      adapterType: "corpforge_runner",
      adapterConfig: { provider: "codex", model: "gpt-5.6-luna" },
    });
  });

  afterAll(async () => {
    await temporary?.cleanup();
  });

  /** Runs one native session whose provider ends its turn with `payload`. */
  async function failTurn(options: {
    payload: Record<string, unknown>;
    replayed?: boolean;
    responsibleUserId?: string | null;
    identity?: ProviderLimitIdentity;
    during?: () => Promise<void>;
  }) {
    const issueId = randomUUID();
    const runId = randomUUID();
    const [issue] = await db
      .insert(issues)
      .values({
        id: issueId,
        companyId,
        title: "Reply after a capacity failure",
        status: "in_progress",
        workMode: "standard",
        assigneeAgentId: agentId,
      })
      .returning();
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        id: runId,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: issueId,
        invocationSource: "assignment",
        triggerDetail: "system",
        contextSnapshot: { issueId, providerLimitIdentity: options.identity ?? { account: "recorded-account", model: "gpt-5.6-luna" } },
        responsibleUserId: options.responsibleUserId ?? null,
      })
      .returning();
    await db
      .update(issues)
      .set({ executionRunId: runId })
      .where(eq(issues.id, issueId));
    const native = await prepareNativeHeartbeatRun({
      db,
      run,
      issue,
      environmentLeaseId: randomUUID(),
    });
    const [contract] = await db
      .select()
      .from(completionContracts)
      .where(eq(completionContracts.issueId, issueId));
    const completionInput = buildNativeCompletionContract(issue, {
      revision: contract.revision,
    });
    expect(completionInput).toEqual(contract.contractJson);
    await db.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase: "observed",
    });
    // A real terminal follows provider session establishment. Keep the
    // recovery evidence explicit; this must not be a bootstrap retry.
    await db
      .update(heartbeatRuns)
      .set({
        runnerProfileJson: {
          sessionCheckpoint: {
            providerSessionId: "capacity-test-provider-session",
            providerIdentity: { threadId: "capacity-test-thread" },
          },
        },
      })
      .where(eq(heartbeatRuns.id, runId));

    const execution: NativeExecutionInputV1 = {
      schema: "corpforge.native-execution-input.v1",
      binding: {
        companyId,
        runId,
        issueId,
        agentId,
        executionWorkspaceId: runId,
      },
      provider: { kind: "codex", model: "gpt-5.6-luna" },
      task: {
        identifier: issueId,
        title: issue.title,
        description: null,
        prompt: "Reply to the current message.",
        workMode: "standard",
      },
      workspace: {
        cwd: "/tmp",
        repoUrl: null,
        repoRef: null,
        branchName: null,
      },
      session: {
        normalizedSessionId: native.normalizedSessionId,
        driverKind: "codex_app_server",
        protocolVersion: 1,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      },
      completionContract: {
        id: contract.id,
        sha256: contract.canonicalSha256,
        schemaVersion: "corpforge.completion-contract.v1",
        contract: completionInput,
      },
      interactionResponses: [],
      credentialBindings: [],
    };
    const event: PrpEvent = {
      schema: "corpforge.prp.event.v1",
      runId,
      normalizedSessionId: native.normalizedSessionId,
      turnId: native.turnId,
      sourceInstanceId: native.runnerInstanceId,
      sourceEventId: "capacity-terminal",
      sourceSeq: 1,
      sourceKind: "runner",
      eventType: "turn.failed",
      schemaVersion: 1,
      priority: 0,
      emittedAt: new Date().toISOString(),
      payload: options.payload,
    };
    const openInput = {
      identity: {
        companyId,
        issueId,
        runId,
        agentId,
        sessionId: native.normalizedSessionId,
      },
      backendKind: "mock" as const,
      sourceInstanceId: native.runnerInstanceId,
    };
    if (options.replayed) {
      // Model a controller crash after the event commit but before its
      // observational callback or failure coordinator could run.
      const priorPort = new CorpforgeControlPlanePort(db, {
        companyId,
        issueId,
        runId,
        agentId,
        sessionId: native.normalizedSessionId,
        sourceInstanceId: native.runnerInstanceId,
        controlPlaneSourceInstanceId: "prior-controller",
        completionContractId: contract.id,
        completionContractSha256: contract.canonicalSha256,
      });
      await priorPort.openRun(openInput);
      expect((await priorPort.appendEvent(event)).disposition).toBe(
        "committed",
      );
    }
    provider.execute
      .mockReset()
      .mockImplementation(
        async (executeOptions: { controlPlane: ControlPlanePort }) => {
          await executeOptions.controlPlane.openRun(openInput);
          await options.during?.();
          const appended = await executeOptions.controlPlane.appendEvent(event);
          expect(appended.disposition).toBe(
            options.replayed ? "duplicate" : "committed",
          );
          // Production reports the provider terminal through the event, not by
          // pattern-matching this exception's arbitrary message.
          throw new Error("provider turn stopped");
        },
      );
    await expect(
      executeCorpforgeNativeSession({
        db,
        execution,
        runnerInstanceId: native.runnerInstanceId,
        backend: {
          descriptor: async () => {
            throw new Error(
              "Unexpected provider descriptor call in capacity test",
            );
          },
          openSession: async () => {
            throw new Error(
              "Unexpected provider session call in capacity test",
            );
          },
        },
      }),
    ).rejects.toThrow("provider turn stopped");
    expect(provider.execute).toHaveBeenCalledTimes(1);
    return { runId, issueId, sourceEventId: event.sourceEventId };
  }

  async function holdFor(issueId: string) {
    const [recovery] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    return recovery;
  }

  it.each([false, true])(
    "stops automatic retries for a durable usage terminal (replayed=%s)",
    async (replayed) => {
      const { runId, issueId, sourceEventId } = await failTurn({
        replayed,
        payload: {
          status: "failed",
          error: {
            codexErrorInfo: "usageLimitExceeded",
            message: "Private account metadata",
          },
        },
      });
      const [coordinator] = await db
        .select()
        .from(nativeRunFinalizations)
        .where(eq(nativeRunFinalizations.runId, runId));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: "native_provider_usage_limit",
        recoveryState: "blocked",
        attempt: 1,
        nextAttemptAt: null,
        leaseOwner: null,
      });
      const [failedRun] = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      expect(failedRun.errorCode).toBe("native_provider_usage_limit");
      const recovery = await holdFor(issueId);
      expect(recovery).toMatchObject({
        ownerType: "board",
        cause: "native_provider_usage_limit",
        wakePolicy: null,
      });
      expect(recovery.nextAction).toContain(
        "Restore model provider usage capacity",
      );
      expect(recovery.nextAction).not.toContain("Private account metadata");
      const [waitingIssue] = await db
        .select()
        .from(issues)
        .where(eq(issues.id, issueId));
      expect(waitingIssue.status).toBe("blocked");
      const events = await db
        .select()
        .from(heartbeatRunEvents)
        .where(eq(heartbeatRunEvents.runId, runId));
      expect(
        events.filter((row) => row.sourceEventId === sourceEventId),
      ).toHaveLength(1);
      // No reset was reported, so nothing retries the task by itself.
      await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: recovery.id }))
        .resolves.toEqual({ requested: false, reason: "reset_unknown" });
    },
  );

  /** The ACP harness's weekly-limit terminal, as staging recorded it (PAP-1057). */
  function weeklyLimit(resetAt: Date) {
    const month = resetAt.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    const hour = resetAt.getUTCHours();
    const clock = `${hour % 12 || 12}${hour < 12 ? "am" : "pm"}`;
    return {
      status: "failed",
      error: {
        code: "RUNTIME",
        message: "ACP agent reported a terminal limit failure.",
        providerFailure: {
          schema: "corpforge.provider-failure.v1",
          provider: "anthropic",
          phase: "turn",
          category: "quota_exhausted",
          retryability: "requires_action",
          message: `ACP agent reported a terminal limit failure.\nYou've hit your weekly limit · resets ${month} ${resetAt.getUTCDate()}, ${clock} (UTC)`,
        },
      },
    };
  }

  it("waits for a reported usage-limit reset and then requests the task's Retry once", async () => {
    const resetAt = new Date(Date.now() + 2 * 24 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const userId = `user-${randomUUID()}`;
    const { runId, issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: userId });

    const hold = await holdFor(issueId);
    expect(hold).toMatchObject({ cause: "native_provider_usage_limit",
      evidence: expect.objectContaining({ providerLimitResetAt: resetAt.toISOString() }) });
    // The hold says when work resumes, not that its session state is ambiguous.
    expect(hold.nextAction).toBe(`The provider usage limit resets at ${resetAt.toISOString()}. `
      + "CorpForge will retry this task then; Retry starts it sooner if usage capacity is already restored.");

    // A hold saved by the previous release names no reset and calls the state ambiguous.
    const { providerLimitResetAt: _reset, ...oldEvidence } = hold.evidence;
    await db.update(issueRecoveryActions).set({ evidence: oldEvidence, nextAction: "Inspect the original provider failure "
      + "and explicitly resolve the ambiguous session state; do not open a replacement provider session." })
      .where(eq(issueRecoveryActions.id, hold.id));

    // Before the reset nothing starts; the owner keeps the reset as its deadline
    // and tells the reader when work resumes.
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id }))
      .resolves.toEqual({ requested: false, waitUntil: resetAt });
    expect(await holdFor(issueId)).toMatchObject({ nextAction: hold.nextAction,
      evidence: expect.objectContaining({ providerLimitResetAt: resetAt.toISOString() }) });

    // At the reset CorpForge asks for the same Retry the accountable user would.
    const afterReset = new Date(resetAt.getTime() + 1000);
    const outcome = await requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id }, afterReset);
    expect(outcome).toMatchObject({ requested: true });
    const [receipt] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.idempotencyKey, `task-retry:provider-limit-reset:${runId}`)));
    expect(receipt).toMatchObject({ reason: "task_retry", requestedByActorType: "user", requestedByActorId: userId,
      status: "deferred_issue_execution", payload: expect.objectContaining({ issueId,
        taskRetry: expect.objectContaining({ sourceRunId: runId, actorId: userId }) }) });
    expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested",
      requestId: receipt.id, resetAt: resetAt.toISOString() });

    // A second pass never requests another Retry for the same hold.
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id }, afterReset))
      .resolves.toEqual({ requested: false, reason: "not_waiting" });
    const receipts = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "task_retry"),
      eq(agentWakeupRequests.agentId, agentId)));
    expect(receipts.filter(row => (row.payload as Record<string, unknown>).issueId === issueId)).toHaveLength(1);
  });

  it("resumes a hold before its reset once a real request confirms usage", async () => {
    const resetAt = new Date(Date.now() + 2 * 24 * 60 * 60_000);
    const userId = `user-${randomUUID()}`;
    const { runId, issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: userId });
    const hold = await holdFor(issueId);
    const checks = { current: [{ code: "codex_hello_probe_usage_limited", level: "warn" as const, usageLimited: true, message: "Limited" }] as AdapterEnvironmentCheck[] };
    registerServerAdapter({ type: "corpforge_runner", supportsLocalAgentJwt: false,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => ({ adapterType: "corpforge_runner", status: "warn", testedAt: new Date().toISOString(), checks: checks.current }) });
    try {
      const heartbeat = heartbeatService(db);
      const check = () => heartbeat.checkProviderLimit({ companyId, issueId, actor: { actorType: "user", actorId: userId } });
      expect(await check()).toMatchObject({ outcome: "still_limited", resumed: 0 });
      expect(await holdFor(issueId)).toMatchObject({ nextAction: hold.nextAction, evidence: hold.evidence });
      checks.current = [{ code: "codex_hello_probe_passed", level: "info", message: "Passed" }];
      expect(await check()).toMatchObject({ outcome: "usage_available" });
      expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" });
      expect(await check()).toMatchObject({ outcome: "nothing_waiting" });
      const receipts = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.idempotencyKey, `task-retry:${PROVIDER_LIMIT_CONFIRMED_KEY_PREFIX}${runId}`)));
      expect(receipts).toHaveLength(1);
    } finally { unregisterServerAdapter("corpforge_runner"); }
  }, 60_000);

  describe("when the agent changes its account", () => {
    const resetAt = new Date(Date.now() + 2 * 24 * 60 * 60_000);
    const receiptsFor = (issueId: string) => db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.reason, "task_retry"), sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`));
    const currentIdentity = async () => {
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      const { limitAccount, identity } = await resolveTaskProvider(db, { agent: agent!, issueId: null, responsibleUserId: null,
        readRoutineEnv: async () => ({ routineId: null, env: null }) });
      expect(limitAccount).toEqual(expect.any(String));
      return identity!;
    };
    async function blockedTask(payload = weeklyLimit(resetAt)) {
      const identity = await currentIdentity();
      const task = await failTurn({ payload, responsibleUserId: `user-${randomUUID()}` });
      await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: task.issueId, providerLimitIdentity: identity } }).where(eq(heartbeatRuns.id, task.runId));
      return task;
    }
    const useKey = (key: string) => agentService(db).update(agentId, { adapterConfig: { provider: "codex", model: "gpt-5.6-luna", env: { OPENAI_API_KEY: key } } });
    async function whileListening(work: () => Promise<void>) {
      const errors: unknown[] = [];
      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true, onError: error => { errors.push(error); } });
      const heartbeat = heartbeatService(db);
      try {
        await heartbeat.registerProviderLimitConfirmationWork(coordinator, () => true).ready;
        await heartbeat.registerProviderLimitResumeWork(coordinator, () => true).ready;
        await work();
      } finally {
        await coordinator.stop();
        await heartbeat.drainActiveRunExecutions();
      }
      expect(errors).toEqual([]);
    }

    it.each([false, true])("requests the Retry of a blocked task once (restart before recovery=%s)", async restart => {
      const { runId, issueId } = await blockedTask();
      await whileListening(async () => {});
      expect(await receiptsFor(issueId)).toEqual([]);
      const requested = () => vi.waitFor(async () => expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" }),
        { timeout: 15_000, interval: 200 });
      if (restart) {
        await useKey(randomUUID());
        await whileListening(requested);
      } else await whileListening(async () => { await useKey(randomUUID()); await requested(); });
      await whileListening(async () => {});
      const receipts = await receiptsFor(issueId);
      expect(receipts.map(row => row.idempotencyKey)).toEqual([`task-retry:${PROVIDER_LIMIT_ACCOUNT_CHANGED_KEY_PREFIX}${runId}`]);
    }, 60_000);

    it("leaves the Retry to a person after three account changes without a successful run", async () => {
      const { issueId } = await blockedTask();
      const hold = await holdFor(issueId);
      await db.insert(agentWakeupRequests).values([1, 2, 3].map(() => ({ companyId, agentId, source: "on_demand", triggerDetail: "manual",
        reason: "task_retry", status: "completed", idempotencyKey: `task-retry:${PROVIDER_LIMIT_ACCOUNT_CHANGED_KEY_PREFIX}${randomUUID()}`,
        requestedByActorType: "user", requestedByActorId: "user", payload: { issueId }, requestedAt: new Date(Date.now() - 60_000) })));
      await useKey(randomUUID());
      await whileListening(async () => {});
      expect(await receiptsFor(issueId)).toHaveLength(3);
      expect(await holdFor(issueId)).toMatchObject({ nextAction: hold.nextAction, evidence: hold.evidence });
      await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id }, new Date(resetAt.getTime() + 1000)))
        .resolves.toMatchObject({ requested: true });
    }, 60_000);

    it("accepts the third Retry again when its first request stopped before the task recorded it", async () => {
      const { runId, issueId } = await blockedTask();
      const hold = await holdFor(issueId);
      await db.insert(agentWakeupRequests).values([1, 2].map(() => ({ companyId, agentId, source: "on_demand", triggerDetail: "manual",
        reason: "task_retry", status: "completed", idempotencyKey: `task-retry:${PROVIDER_LIMIT_ACCOUNT_CHANGED_KEY_PREFIX}${randomUUID()}`,
        requestedByActorType: "user", requestedByActorId: "user", payload: { issueId }, requestedAt: new Date(Date.now() - 60_000) })));
      const request = () => requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id, beforeReset: "account_changed" });
      await db.execute(sql.raw(`create function refuse_marker() returns trigger language plpgsql as $$ begin raise exception 'database unavailable'; end $$;
        create trigger refuse_marker before update on issue_recovery_actions for each row when (new.id = '${hold.id}') execute function refuse_marker();`));
      try { await expect(request()).rejects.toThrow(); } finally { await db.execute(sql.raw("drop function refuse_marker() cascade")); }
      const receipts = await receiptsFor(issueId);
      expect(receipts).toHaveLength(3);
      const accepted = receipts.find(row => row.idempotencyKey?.endsWith(runId));
      expect(await request()).toEqual({ requested: true, requestId: accepted!.id });
      expect(await receiptsFor(issueId)).toHaveLength(3);
      expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested", requestId: accepted!.id });
    }, 60_000);

    async function newAccountLimitedUntil(limitedUntil: Date) {
      const key = randomUUID();
      await useKey(key);
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "automation", triggerDetail: "system", status: "failed",
        errorCode: "provider_quota", startedAt: new Date(), finishedAt: new Date(), resultJson: { retryNotBefore: limitedUntil.toISOString() },
        contextSnapshot: { providerLimitIdentity: await currentIdentity() } }).returning();
      return run!;
    }
    const limitUntil = (reset: Date) => {
      const payload = weeklyLimit(reset);
      (payload.error.providerFailure as Record<string, unknown>).retryAt = reset.toISOString();
      return payload;
    };

    it("does not retry a blocked task at the old reset while the new account has a later limit", async () => {
      const soon = new Date(Date.now() + 8000), later = new Date(Date.now() + 3 * 60 * 60_000);
      const { issueId } = await blockedTask(limitUntil(soon));
      const limit = await newAccountLimitedUntil(later);
      await whileListening(async () => {
        await vi.waitFor(async () => expect((await holdFor(issueId)).evidence).toMatchObject({ providerLimitResetAt: later.toISOString() }), { timeout: 20_000, interval: 200 });
        expect(Date.now()).toBeGreaterThanOrEqual(soon.getTime());
        expect(await receiptsFor(issueId)).toEqual([]);
        expect((await holdFor(issueId)).nextAction).toContain(later.toISOString());
      });
      await whileListening(async () => {});
      expect(await receiptsFor(issueId)).toEqual([]);
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, limit.id));
      const hold = await holdFor(issueId);
      const atReset = new Date(later.getTime() + 23 * 60 * 60_000);
      const outcomes = await Promise.all([requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id }, atReset),
        requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id, beforeReset: "account_changed" }, atReset)]);
      const accepted = new Set(outcomes.flatMap(outcome => outcome.requested ? [outcome.requestId] : []));
      expect(accepted.size).toBe(1);
      expect((await receiptsFor(issueId)).filter(row => row.status !== "coalesced")).toHaveLength(1);
    }, 60_000);

    it("retries a blocked task that waits for a new account when the agent returns to an account whose limit ended", async () => {
      const original = (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!.adapterConfig;
      const soon = new Date(Date.now() + 8000), later = new Date(Date.now() + 3 * 60 * 60_000);
      const { issueId } = await blockedTask(limitUntil(soon));
      const limit = await newAccountLimitedUntil(later);
      await whileListening(async () => {
        await vi.waitFor(async () => expect((await holdFor(issueId)).evidence).toMatchObject({ providerLimitResetAt: later.toISOString() }), { timeout: 20_000, interval: 200 });
        await agentService(db).update(agentId, { adapterConfig: original });
        await vi.waitFor(async () => expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" }), { timeout: 15_000, interval: 200 });
      });
      expect(await receiptsFor(issueId)).toHaveLength(1);
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, limit.id));
    }, 60_000);

    it("requests the Retry once when the account changed while the run that failed was still working", async () => {
      let runId = "", issueId = "";
      await whileListening(async () => {
        ({ runId, issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: `user-${randomUUID()}`, identity: await currentIdentity(),
          during: async () => {
            await useKey(randomUUID());
            await new Promise(resolve => setTimeout(resolve, 2500));
          } }));
        await vi.waitFor(async () => expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" }), { timeout: 15_000, interval: 200 });
      });
      expect((await receiptsFor(issueId)).map(row => row.idempotencyKey)).toEqual([`task-retry:${PROVIDER_LIMIT_ACCOUNT_CHANGED_KEY_PREFIX}${runId}`]);
    }, 60_000);

    const resolveHolds = () => db.update(issueRecoveryActions).set({ status: "resolved", resolvedAt: new Date() }).where(eq(issueRecoveryActions.companyId, companyId));
    const expectLeftToPerson = async (issueId: string) => {
      const hold = await holdFor(issueId);
      expect(hold).toMatchObject({ status: "active", nextAction: expect.stringContaining("Retry the task when usage capacity is available."),
        evidence: { providerLimitResume: { state: "not_requested", reason: "wait_limit_reached" } } });
      expect(await receiptsFor(issueId)).toEqual([]);
    };

    it("stops moving the automatic Retry to later limits eight days after the failure", async () => {
      const first = new Date(Date.now() + 2 * 60 * 60_000);
      const { runId, issueId } = await blockedTask(limitUntil(first));
      const hold = await holdFor(issueId);
      const [failure] = await db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, runId), eq(heartbeatRunEvents.eventType, "turn.failed")));
      const latest = failure!.createdAt.getTime() + PROVIDER_LIMIT_RESUME_MAX_WAIT_MS;
      const waits: number[] = [];
      let now = first;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const limitedUntil = new Date(now.getTime() + 23 * 60 * 60_000);
        const outcome = await requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id, limitedUntil: async () => limitedUntil }, now);
        if (!("waitUntil" in outcome)) {
          expect(outcome).toEqual({ requested: false, reason: "wait_limit_reached" });
          break;
        }
        waits.push(outcome.waitUntil.getTime());
        now = outcome.waitUntil;
      }
      expect(waits).toHaveLength(8);
      expect(Math.max(...waits)).toBeLessThanOrEqual(latest);
      await expectLeftToPerson(issueId);
      await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id }, now)).resolves.toEqual({ requested: false, reason: "not_waiting" });
    }, 60_000);

    it("does not schedule or start a blocked task in either queue after its longest wait", async () => {
      await resolveHolds();
      const startedAt = Date.now();
      const { runId, issueId } = await blockedTask(limitUntil(new Date(startedAt + 3000)));
      const latest = startedAt + 20_000;
      await db.update(heartbeatRunEvents).set({ createdAt: new Date(latest - PROVIDER_LIMIT_RESUME_MAX_WAIT_MS) }).where(eq(heartbeatRunEvents.runId, runId));
      const second = new Date(startedAt + 10_000);
      const limits = [await newAccountLimitedUntil(second)];
      const limitCheck = createProviderLimitCheck(db, {
        previewResponsibleUserId: async run => run.responsibleUserId, readRoutineEnv: async () => ({ routineId: null, env: null }),
        runDispatch: { evaluateScheduledRetryGate: vi.fn() }, advanceScheduledRetry: vi.fn(), triggerIssueMonitor: vi.fn(),
        resumeTaskRetry: async () => undefined, worktreeExecutionCutoff: async () => null, canStartWork: async () => true,
      });
      expect((await limitCheck.resumeConfirmed(companyId)).limitedUntil).toEqual(second);
      await whileListening(async () => {
        await vi.waitFor(async () => expect((await holdFor(issueId)).evidence).toMatchObject({ providerLimitResetAt: second.toISOString() }), { timeout: 15_000, interval: 200 });
        limits.push(await newAccountLimitedUntil(new Date(startedAt + 3 * 60 * 60_000)));
        await vi.waitFor(() => expectLeftToPerson(issueId), { timeout: 15_000, interval: 200 });
      });
      expect(await limitCheck.resumeConfirmed(companyId)).toEqual({ failed: 0, limitedUntil: null });
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(latest), { timeout: 25_000, interval: 200 });
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.id, limits.map(run => run.id)));
      await whileListening(async () => { await useKey(randomUUID()); await new Promise(resolve => setTimeout(resolve, 2500)); });
      await expectLeftToPerson(issueId);
      await resolveHolds();
    }, 90_000);

    it("requests the Retry of a blocked task when its agent resumes after the account changed during the pause", async () => {
      const { runId, issueId } = await blockedTask();
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      await db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"], pauseReason: "manual" }).where(eq(agents.id, agentId));
      await whileListening(async () => {
        await useKey(randomUUID());
        await new Promise(resolve => setTimeout(resolve, 2500));
        expect(await receiptsFor(issueId)).toEqual([]);
        await resumePausedAgent(db, agentId);
        await vi.waitFor(async () => expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" }), { timeout: 15_000, interval: 200 });
      });
      expect((await receiptsFor(issueId)).map(row => row.idempotencyKey)).toEqual([`task-retry:${PROVIDER_LIMIT_ACCOUNT_CHANGED_KEY_PREFIX}${runId}`]);
      await db.update(agents).set({ status: agent!.status, lifecycleState: agent!.lifecycleState, lifecycleHolds: agent!.lifecycleHolds, pauseReason: null }).where(eq(agents.id, agentId));
    }, 60_000);
  });

  it.each([
    ["has no run yet", null, 0, "CorpForge accepted the Retry of 1 task, but its work has not started yet."],
    ["has a queued run", "queued", 1, "CorpForge resumed 1 task that waited for this account."],
    ["has a cancelled run", "cancelled", 0, "did not start because another control still applies."],
  ])("counts a native task as resumed only for its real run: %s", async (_name, runStatus, resumed, message) => {
    const userId = `user-${randomUUID()}`;
    const { issueId } = await failTurn({ payload: weeklyLimit(new Date(Date.now() + 2 * 24 * 60 * 60_000)), responsibleUserId: userId });
    registerServerAdapter({ type: "corpforge_runner", supportsLocalAgentJwt: false,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => ({ adapterType: "corpforge_runner", status: "pass", testedAt: new Date().toISOString(),
        checks: [{ code: "codex_hello_probe_passed", level: "info", message: "Passed" }] }) });
    await db.execute(sql.raw(`create function link_retry_run() returns trigger language plpgsql as $$
      declare linked uuid; begin
        if new.source_issue_id = '${issueId}' and new.evidence #>> '{providerLimitResume,requestId}' is not null then
          insert into heartbeat_runs (company_id, agent_id, status, invocation_source) values ('${companyId}', '${agentId}', '${runStatus}', 'on_demand') returning id into linked;
          update agent_wakeup_requests set status = 'coalesced', run_id = linked where id::text = new.evidence #>> '{providerLimitResume,requestId}';
        end if; return null; end $$`));
    if (runStatus) await db.execute(sql.raw("create trigger link_retry_run after update on issue_recovery_actions for each row execute function link_retry_run()"));
    try {
      const suppressed = heartbeatService(db, { runtimeEnv: { ...process.env, CORPFORGE_RESTORE_IN_PROGRESS: "true" } });
      const result = await suppressed.checkProviderLimit({ companyId, issueId, actor: { actorType: "user", actorId: userId } });
      expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" });
      expect(result).toMatchObject({ outcome: "usage_available", resumed, message: expect.stringContaining(message) });
      if (runStatus) expect(result.message).not.toContain("CorpForge accepted the Retry");
    } finally {
      unregisterServerAdapter("corpforge_runner");
      await db.execute(sql.raw("drop function link_retry_run() cascade"));
      await db.delete(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "queued")));
    }
  }, 60_000);

  it("keeps a hold whose limit was reported during the check, also when its reset has passed", async () => {
    const userId = `user-${randomUUID()}`;
    const { issueId } = await failTurn({ payload: weeklyLimit(new Date(Date.now() + 2 * 24 * 60 * 60_000)), responsibleUserId: userId });
    let laterIssueId = "";
    registerServerAdapter({ type: "corpforge_runner", supportsLocalAgentJwt: false,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => {
        const resetAt = new Date(Date.now() + 3000);
        const payload = weeklyLimit(resetAt);
        (payload.error.providerFailure as Record<string, unknown>).retryAt = resetAt.toISOString();
        laterIssueId = (await failTurn({ payload, responsibleUserId: userId })).issueId;
        await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(resetAt.getTime()), { timeout: 10_000, interval: 100 });
        return { adapterType: "corpforge_runner", status: "pass", testedAt: new Date().toISOString(),
          checks: [{ code: "codex_hello_probe_passed", level: "info", message: "Passed" }] };
      } });
    try {
      const result = await heartbeatService(db).checkProviderLimit({ companyId, issueId, actor: { actorType: "user", actorId: userId } });
      expect(result).toMatchObject({ outcome: "usage_available" });
      expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" });
      expect((await holdFor(laterIssueId)).evidence.providerLimitResume).toBeUndefined();
      expect(result.message).toContain("1 task keeps waiting because the provider reported a usage limit after the check started.");
    } finally {
      unregisterServerAdapter("corpforge_runner");
      if (laterIssueId) await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, laterIssueId));
    }
  }, 60_000);

  it("tries a confirmed resume again when the Retry was only busy", async () => {
    const userId = `user-${randomUUID()}`;
    const { issueId } = await failTurn({ payload: weeklyLimit(new Date(Date.now() + 2 * 24 * 60 * 60_000)), responsibleUserId: userId });
    registerServerAdapter({ type: "corpforge_runner", supportsLocalAgentJwt: false,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => ({ adapterType: "corpforge_runner", status: "pass", testedAt: new Date().toISOString(),
        checks: [{ code: "codex_hello_probe_passed", level: "info", message: "Passed" }] }) });
    try {
      const heartbeat = heartbeatService(db);
      const check = () => heartbeat.checkProviderLimit({ companyId, issueId, actor: { actorType: "user", actorId: userId } });
      taskRetry.busy = true;
      expect(await check()).toMatchObject({ outcome: "usage_available", resumed: 0,
        message: expect.stringContaining("CorpForge could not start 1 task because of an error.") });
      taskRetry.busy = false;
      expect((await holdFor(issueId)).evidence.providerLimitResume).toBeUndefined();
      expect(await check()).toMatchObject({ outcome: "usage_available" });
      expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" });
    } finally {
      taskRetry.busy = false;
      unregisterServerAdapter("corpforge_runner");
    }
  }, 60_000);

  it("counts the Retry that the check requested when recovery runs at the same time", async () => {
    const userId = `user-${randomUUID()}`;
    const { issueId } = await failTurn({ payload: weeklyLimit(new Date(Date.now() + 2 * 24 * 60 * 60_000)), responsibleUserId: userId });
    registerServerAdapter({ type: "corpforge_runner", supportsLocalAgentJwt: false,
      execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
      testEnvironment: async () => ({ adapterType: "corpforge_runner", status: "pass", testedAt: new Date().toISOString(),
        checks: [{ code: "codex_hello_probe_passed", level: "info", message: "Passed" }] }) });
    let recovery: Promise<unknown> | undefined;
    const limitCheck = createProviderLimitCheck(db, {
      previewResponsibleUserId: async run => run.responsibleUserId, readRoutineEnv: async () => ({ routineId: null, env: null }),
      runDispatch: { evaluateScheduledRetryGate: vi.fn() },
      advanceScheduledRetry: vi.fn(),
      triggerIssueMonitor: vi.fn(),
      resumeTaskRetry: async () => undefined,
      worktreeExecutionCutoff: async () => null,
      canStartWork: async () => {
        if (!recovery) {
          recovery = limitCheck.resumeConfirmed(companyId);
          await Promise.race([recovery, new Promise(resolve => setTimeout(resolve, 2000))]);
        }
        return true;
      },
    });
    try {
      const result = await limitCheck.checkProviderLimit({ companyId, issueId, actor: { actorType: "user", actorId: userId } });
      await recovery;
      expect(recovery).toBeDefined();
      expect(result).toMatchObject({ outcome: "usage_available",
        message: expect.stringContaining("CorpForge accepted the Retry of 1 task, but its work has not started yet.") });
      expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested" });
    } finally { unregisterServerAdapter("corpforge_runner"); }
  }, 60_000);

  it("resumes a hold whose automatic Retry was given up once usage is confirmed", async () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const { runId, issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: `user-${randomUUID()}` });
    await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    const hold = await holdFor(issueId);
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id }, new Date(resetAt.getTime() + 1000)))
      .resolves.toEqual({ requested: false, reason: "reset_unknown" });
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id, beforeReset: "usage_confirmed" }))
      .resolves.toMatchObject({ requested: true });
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id, beforeReset: "usage_confirmed" }))
      .resolves.toEqual({ requested: false, reason: "not_waiting" });
  });

  it("starts the Retry from the hold's own deadline after a restart rebuilds it", async () => {
    // A typed reset a few seconds out; the owner learns it only from durable rows.
    const resetAt = new Date(Date.now() + 3000);
    const payload = weeklyLimit(resetAt);
    (payload.error.providerFailure as Record<string, unknown>).retryAt = resetAt.toISOString();
    const userId = `user-${randomUUID()}`;
    const { issueId } = await failTurn({ payload, responsibleUserId: userId });
    const hold = await holdFor(issueId);
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      onError: error => { errors.push(error); } });
    const resume = vi.fn(async () => undefined);
    try {
      const worker = registerProviderLimitResumeWork(db, coordinator,
        { resume, schedulingSuppressed: async () => false }, () => true);
      await worker.ready;
      // Nothing starts before the reset.
      expect(resume).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1), { timeout: 20_000, interval: 200 });
      const [receipt] = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, "task_retry"),
        eq(agentWakeupRequests.requestedByActorId, userId)));
      expect(resume).toHaveBeenCalledWith(companyId, receipt.id);
      expect(Date.now()).toBeGreaterThanOrEqual(resetAt.getTime());
      expect((await holdFor(issueId)).evidence.providerLimitResume).toMatchObject({ state: "requested", requestId: receipt.id });
      expect(hold.id).toBe((await holdFor(issueId)).id);
    } finally {
      await coordinator.stop();
    }
    expect(errors).toEqual([]);
  }, 30_000);

  it("leaves a visible Retry when no user is accountable for the run", async () => {
    const resetAt = new Date(Date.now() + 3 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const { issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: null });
    const hold = await holdFor(issueId);
    expect(hold.nextAction).toBe(`The provider usage limit resets at ${resetAt.toISOString()}. `
      + "Retry the task after that time, or sooner if usage capacity is restored.");
    const outcome = await requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id },
      new Date(resetAt.getTime() + 1000));
    expect(outcome).toEqual({ requested: false, reason: "no_accountable_user" });
    expect((await holdFor(issueId)).nextAction).toBe("CorpForge did not retry this task after the provider usage limit "
      + "reset because no user is accountable for the run. Retry the task when usage capacity is available.");
  });

  it("prepares a connected chat conversation's Retry through the chat service", async () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const userId = `user-${randomUUID()}`;
    const { runId, issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: userId });
    // The task belongs to a restricted external chat conversation.
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Slack", type: "chat" }).returning();
    const connectionId = randomUUID();
    await db.insert(toolConnections).values({ id: connectionId, companyId, applicationId: application!.id, uid: connectionId,
      name: "Slack", transport: "chat_sdk", connectionPurpose: "channel" });
    const endpointId = randomUUID();
    await db.insert(chatEndpoints).values({ id: endpointId, companyId, connectionId, provider: "slack", publicId: endpointId,
      assignedAgentId: agentId, status: "active", externalExecutionPolicy: "restricted" });
    await db.insert(chatConversations).values({ companyId, endpointId, issueId, externalConversationId: "channel",
      externalThreadId: issueId, externalLabel: "#limits", state: "waiting" });
    const hold = await holdFor(issueId);
    const chatActionId = randomUUID();
    const prepareChatRetry = vi.fn(async () => ({ actionId: chatActionId }));
    const outcome = await requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id, prepareChatRetry },
      new Date(resetAt.getTime() + 1000));
    expect(outcome).toMatchObject({ requested: true });
    expect(prepareChatRetry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      companyId, issueId, agentId, failedRunId: runId, initiatedByUserId: userId }));
    const [receipt] = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.idempotencyKey, `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${runId}`)));
    expect(receipt.payload).toMatchObject({ taskRetry: expect.objectContaining({ chatActionId }) });
  });

  it("replaces the retry promise on every give-up path", async () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const afterReset = new Date(resetAt.getTime() + 1000);
    // The failed run's terminal can no longer be read as a provider-observed reset.
    const unreadable = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: `user-${randomUUID()}` });
    await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, unreadable.runId));
    const unreadableHold = await holdFor(unreadable.issueId);
    expect(unreadableHold.nextAction).toContain("CorpForge will retry this task then");
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: unreadableHold.id }, afterReset))
      .resolves.toEqual({ requested: false, reason: "reset_unknown" });
    expect((await holdFor(unreadable.issueId)).nextAction).toBe("CorpForge did not retry this task after the provider "
      + "usage limit reset because the provider's reset could no longer be read. Retry the task when usage capacity is available.");
    // The hold's run no longer failed for the usage limit.
    const changed = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: `user-${randomUUID()}` });
    await db.update(heartbeatRuns).set({ errorCode: "adapter_failed" }).where(eq(heartbeatRuns.id, changed.runId));
    const changedHold = await holdFor(changed.issueId);
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: changedHold.id }, afterReset))
      .resolves.toEqual({ requested: false, reason: "source_run_mismatch" });
    expect((await holdFor(changed.issueId)).nextAction).toBe("CorpForge did not retry this task after the provider "
      + "usage limit reset because the failed run no longer matches this hold. Retry the task when usage capacity is available.");
  });

  it("stops after three automatic Retries in a row and counts again after a successful run", async () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const afterReset = new Date(resetAt.getTime() + 1000);
    const userId = `user-${randomUUID()}`;
    const { issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: userId });
    const hold = await holdFor(issueId);
    // Earlier usage-limit Retries on this task, none followed by a success.
    const earlierRetry = (task: string) => ({ companyId, agentId, source: "on_demand", triggerDetail: "manual",
      reason: "task_retry", status: "completed", idempotencyKey: `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${randomUUID()}`,
      requestedByActorType: "user", requestedByActorId: userId, payload: { issueId: task },
      requestedAt: new Date(Date.now() - 60_000) });
    // Two in a row still leave this one.
    await db.insert(agentWakeupRequests).values([earlierRetry(issueId), earlierRetry(issueId)]);
    const [third] = await db.insert(agentWakeupRequests).values(earlierRetry(issueId)).returning();
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id }, afterReset))
      .resolves.toEqual({ requested: false, reason: "automatic_retry_budget_used" });
    expect((await holdFor(issueId)).nextAction).toBe("CorpForge did not retry this task after the provider usage limit "
      + "reset because three automatic Retries in a row did not restore usage. Retry the task when usage capacity is available.");
    expect(third.id).toBeTruthy();

    // A successful run on the task after earlier Retries restores the budget.
    const second = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: userId });
    await db.insert(agentWakeupRequests).values([earlierRetry(second.issueId), earlierRetry(second.issueId),
      earlierRetry(second.issueId)]);
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", runtimeMode: "native",
      nativeIssueId: second.issueId, invocationSource: "assignment", triggerDetail: "system",
      contextSnapshot: { issueId: second.issueId }, finishedAt: new Date(Date.now() - 1000),
      createdAt: new Date(Date.now() - 10 * 60_000) });
    const secondHold = await holdFor(second.issueId);
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: secondHold.id }, afterReset))
      .resolves.toMatchObject({ requested: true });
  });

  it("does not count the Retries of a confirmed check as automatic Retries", async () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const userId = `user-${randomUUID()}`;
    const checked = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: userId });
    const confirmed = await requestProviderLimitResumeRetry(db, { companyId, actionId: (await holdFor(checked.issueId)).id, beforeReset: "usage_confirmed" });
    if (!confirmed.requested) throw new Error("The confirmed Retry was not requested");
    const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, confirmed.requestId));
    const { issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: userId });
    await db.insert(agentWakeupRequests).values([1, 2, 3].map(() => ({ companyId, agentId, source: "on_demand", triggerDetail: "manual",
      reason: "task_retry", status: "completed", idempotencyKey: receipt!.idempotencyKey!.replace(checked.runId, randomUUID()),
      requestedByActorType: "user", requestedByActorId: userId, payload: { issueId }, requestedAt: new Date(Date.now() - 60_000) })));
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: (await holdFor(issueId)).id }, new Date(resetAt.getTime() + 1000)))
      .resolves.toMatchObject({ requested: true });
  });

  it("rebuilds every waiting hold after a restart, past one page", async () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const { issueId } = await failTurn({ payload: weeklyLimit(resetAt), responsibleUserId: `user-${randomUUID()}` });
    const hold = await holdFor(issueId);
    // A hold saved before holds named their reset; it sorts after 600 others.
    const { providerLimitResetAt: _reset, ...oldEvidence } = hold.evidence;
    await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id));
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "Other holds", issuePrefix: "OTH" });
    const otherIssues = Array.from({ length: 600 }, () => randomUUID());
    await db.insert(issues).values(otherIssues.map(id => ({ id, companyId: otherCompanyId, title: "Other", status: "in_progress" })));
    const { id: _id, companyId: _company, sourceIssueId: _issue, createdAt: _c, updatedAt: _u, ...template } = hold;
    for (let page = 0; page < 6; page++) {
      await db.insert(issueRecoveryActions).values(Array.from({ length: 100 }, (_, index) => ({ ...template,
        companyId: otherCompanyId, sourceIssueId: otherIssues[page * 100 + index]!,
        id: `00000000-0000-4000-8000-${String(page * 100 + index).padStart(12, "0")}`,
        evidence: { ...oldEvidence, runId: randomUUID() } })));
    }
    await db.insert(issueRecoveryActions).values({ ...hold, id: `ffffffff-ffff-4fff-bfff-${randomUUID().slice(-12)}`,
      evidence: oldEvidence });
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      onError: error => { errors.push(error); } });
    try {
      const worker = registerProviderLimitResumeWork(db, coordinator,
        { resume: vi.fn(async () => undefined), schedulingSuppressed: async () => false }, () => true);
      await worker.ready;
      // The hold past the first page reads its reset and records it.
      await vi.waitFor(async () => expect((await holdFor(issueId)).evidence.providerLimitResetAt).toBe(resetAt.toISOString()),
        { timeout: 25_000, interval: 250 });
    } finally {
      await coordinator.stop();
    }
    expect(errors).toEqual([]);
  }, 40_000);

  it("reports a reset beyond the automatic wait without retrying by itself", async () => {
    // A monthly limit, typed by the provider, three weeks out.
    const resetAt = new Date(Date.now() + 21 * 24 * 60 * 60_000);
    resetAt.setUTCMinutes(0, 0, 0);
    const payload = weeklyLimit(resetAt);
    (payload.error.providerFailure as Record<string, unknown>).retryAt = resetAt.toISOString();
    const userId = `user-${randomUUID()}`;
    const { issueId } = await failTurn({ payload, responsibleUserId: userId });
    const hold = await holdFor(issueId);
    expect(hold.nextAction).toBe(`The provider usage limit resets at ${resetAt.toISOString()}. `
      + "Retry the task after that time, or sooner if usage capacity is restored.");
    expect(hold.evidence).toMatchObject({ providerLimitResetAt: resetAt.toISOString(), providerLimitAutomatic: false });
    await expect(requestProviderLimitResumeRetry(db, { companyId, actionId: hold.id },
      new Date(resetAt.getTime() + 1000))).resolves.toEqual({ requested: false, reason: "reset_beyond_wait" });
    expect((await holdFor(issueId)).nextAction).toBe(hold.nextAction);
    const receipts = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.requestedByActorId, userId)));
    expect(receipts).toEqual([]);
  });
});
