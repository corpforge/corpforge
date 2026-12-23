import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@corpforge/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { agentExecutionsHaveStopped } from "../services/agent-execution-stop.js";
import { recoveryService } from "../services/recovery/service.ts";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.ts";
import type { AdapterExecutionContext, AdapterExecutionResult } from "../adapters/index.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_context: AdapterExecutionContext): Promise<AdapterExecutionResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Suppressed repair test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })),
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("suppressed disposition repair", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let beforeDispatch: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("corpforge-suppressed-repair-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, CORPFORGE_IN_WORKTREE: "false" },
      beforeChatControlRecoveryCheck: async ({ stage }) => {
        if (stage === "dispatch") await beforeDispatch?.();
      },
    });
    await db.insert(authUsers).values({
      id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date(),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    beforeDispatch = null;
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(heartbeatRuns.status, "scheduled_retry"));
    mockAdapterExecute.mockClear();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
  });

  async function seed(contextExtras: Record<string, unknown> = {}, adapterType = "codex_local") {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), sourceRunId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Suppressed repair", issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType,
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Wait for CI", status: "in_progress", assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId, companyId, agentId, invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy",
      contextSnapshot: { issueId, ...contextExtras }, startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 30_000),
      createdAt: new Date(Date.now() - 60_000), responsibleUserId: "responsible-user",
    });
    const issue = async () => (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!;
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const holds = () => db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.cause, "legacy_execution_requires_reconciliation"),
    ));
    const sweep = async () => {
      await heartbeat.reconcileStrandedAssignedIssues({ companyId });
      await recoveryService(db, { enqueueWakeup: heartbeat.wakeup }).reconcileActiveRecoveryActions({ companyId });
      await settleUnrecoverableExecutions(db);
    };
    const suppress = async (gate: () => PromiseLike<unknown>) => {
      beforeDispatch = async () => {
        beforeDispatch = null;
        await gate();
      };
      expect(await heartbeat.reconcileStrandedAssignedIssues({ companyId })).toMatchObject({ dispositionRepairRequeued: 1 });
      const repair = (await runs()).find((run) => run.id !== sourceRunId)!;
      await vi.waitFor(async () => {
        expect(["queued", "running"]).not.toContain((await heartbeat.getRun(repair.id))?.status);
      }, { timeout: 30_000 });
      await heartbeat.drainActiveRunExecutions();
      beforeDispatch = null;
      return (await heartbeat.getRun(repair.id))!;
    };
    return { companyId, agentId, issueId, sourceRunId, issue, runs, holds, sweep, suppress };
  }

  async function addAgent(companyId: string) {
    const id = randomUUID();
    await db.insert(agents).values({
      id, companyId, name: "New owner", role: "engineer", status: "idle", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    return id;
  }

  it.each([
    ["no earlier failures", {}],
    ["two earlier failure retries", {
      executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 },
    }],
  ])("keeps the task and its monitor after a durable_wait suppression with %s", async (_label, context) => {
    const f = await seed(context);
    const dueAt = new Date(Date.now() + 3_600_000);
    const repair = await f.suppress(() =>
      db.update(issues).set({ monitorNextCheckAt: dueAt }).where(eq(issues.id, f.issueId)));
    expect(repair).toMatchObject({
      status: "cancelled", errorCode: "legacy_disposition_repair_suppressed",
      error: "Disposition repair suppressed: durable_wait",
    });
    expect(repair.contextSnapshot).toMatchObject(context);
    expect(await agentExecutionsHaveStopped(db, [f.agentId])).toBe(true);
    await f.sweep();
    await f.sweep();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await f.holds()).toEqual([]);
    expect(await f.issue()).toMatchObject({ status: "in_progress", assigneeAgentId: f.agentId, monitorNextCheckAt: dueAt });

    expect(await heartbeat.tickIssueMonitors(new Date(dueAt.getTime() - 1))).toMatchObject({ triggered: 0 });
    expect(await heartbeat.tickIssueMonitors(new Date(dueAt.getTime() + 1))).toMatchObject({ triggered: 1 });
    await vi.waitFor(() => expect(mockAdapterExecute).toHaveBeenCalledTimes(1), { timeout: 30_000 });
    const monitorRun = (await f.runs()).find((run) => run.id === mockAdapterExecute.mock.calls[0]![0].runId);
    expect(monitorRun?.contextSnapshot).toMatchObject({ issueId: f.issueId, wakeReason: "issue_monitor_due" });
  }, 90_000);

  it("still requires reconciliation when a repair reached the provider", async () => {
    const f = await seed({}, "process");
    mockAdapterExecute.mockRejectedValueOnce(new Error("provider connection lost"));
    const repair = await f.suppress(async () => undefined);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    expect(repair).toMatchObject({ status: "failed" });
    await f.sweep();
    expect(await f.holds()).toEqual([expect.objectContaining({ status: "resolved", outcome: "blocked" })]);
    expect((await f.issue()).status).toBe("blocked");
  }, 90_000);

  it("keeps a visible hold when a paused agent suppresses the repair", async () => {
    const f = await seed();
    const repair = await f.suppress(() =>
      db.update(agents).set({ status: "paused", lifecycleHolds: ["manual"] }).where(eq(agents.id, f.agentId)));
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: agent_not_invokable" });
    await f.sweep();
    expect(await f.holds()).toEqual([expect.objectContaining({ ownerType: "board", outcome: "blocked" })]);
    expect((await f.issue()).status).toBe("blocked");
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 90_000);

  it("keeps a visible hold when the budget suppresses the repair", async () => {
    const f = await seed();
    const repair = await f.suppress(() =>
      db.update(companies).set({ status: "paused", pauseReason: "budget" }).where(eq(companies.id, f.companyId)));
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: budget_blocked" });
    await f.sweep();
    expect(await f.holds()).toEqual([expect.objectContaining({ ownerType: "board", outcome: "blocked" })]);
    expect((await f.issue()).status).toBe("blocked");
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 90_000);

  it("hands a reassigned task to its new owner", async () => {
    const f = await seed();
    const newOwner = await addAgent(f.companyId);
    const repair = await f.suppress(async () => {
      await db.update(issues).set({ assigneeAgentId: newOwner }).where(eq(issues.id, f.issueId));
      await heartbeat.wakeup(newOwner, {
        source: "assignment", triggerDetail: "system", reason: "issue_assigned", requestedByActorType: "system",
        payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId },
      });
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, newOwner));
      expect(wakes).toEqual([expect.objectContaining({ status: "deferred_issue_execution" })]);
    });
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: owner_changed" });
    await vi.waitFor(() => expect(mockAdapterExecute).toHaveBeenCalled(), { timeout: 30_000 });
    expect(new Set(mockAdapterExecute.mock.calls.map(([call]) => call.agent.id))).toEqual(new Set([newOwner]));
    expect(await f.holds()).toEqual([]);
    expect(await f.issue()).toMatchObject({ status: "in_progress", assigneeAgentId: newOwner });
  }, 90_000);

  it.each(["in_review", "done"])("preserves a recorded %s disposition", async (status) => {
    const f = await seed();
    const repair = await f.suppress(() => db.update(issues).set({ status }).where(eq(issues.id, f.issueId)));
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: recorded_disposition" });
    await f.sweep();
    expect(await f.holds()).toEqual([]);
    expect((await f.issue()).status).toBe(status);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 90_000);

  it("leaves the task to a newer scheduled run", async () => {
    const f = await seed();
    const otherRunId = randomUUID();
    const repair = await f.suppress(() => db.insert(heartbeatRuns).values({
      id: otherRunId, companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      status: "scheduled_retry", runtimeMode: "legacy", scheduledRetryAt: new Date(Date.now() + 3_600_000),
      scheduledRetryReason: "workspace_busy", contextSnapshot: { issueId: f.issueId }, responsibleUserId: "responsible-user",
    }));
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: existing_execution" });
    await f.sweep();
    expect(await f.holds()).toEqual([]);
    expect((await f.issue()).status).toBe("in_progress");
    expect((await heartbeat.getRun(otherRunId))?.status).toBe("scheduled_retry");
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 90_000);

  it.each([
    ["paused", { status: "paused", lifecycleHolds: ["manual"] }],
    ["terminated", { status: "terminated" }],
    ["pending approval", { status: "pending_approval" }],
    ["not wakeable on demand", { runtimeConfig: { heartbeat: { wakeOnDemand: false, maxConcurrentRuns: 1 } } }],
  ] as const)("keeps a visible hold when a monitor waits for an agent that is %s", async (_label, patch) => {
    const f = await seed();
    const dueAt = new Date(Date.now() + 3_600_000);
    const repair = await f.suppress(async () => {
      await db.update(issues).set({ monitorNextCheckAt: dueAt }).where(eq(issues.id, f.issueId));
      await db.update(agents).set(patch as Partial<typeof agents.$inferInsert>).where(eq(agents.id, f.agentId));
    });
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: durable_wait" });
    await f.sweep();
    expect(await f.holds()).toEqual([expect.objectContaining({ ownerType: "board", outcome: "blocked" })]);
    expect(await f.issue()).toMatchObject({ status: "blocked", monitorNextCheckAt: dueAt });
    expect(await heartbeat.tickIssueMonitors(new Date(dueAt.getTime() + 1))).toMatchObject({ triggered: 0 });
    expect((await f.issue()).monitorNextCheckAt).toEqual(dueAt);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 90_000);

  it("does not record a next owner when the task loses its assignee", async () => {
    const f = await seed();
    const repair = await f.suppress(() =>
      db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId)));
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: owner_changed" });
    expect(repair.resultJson?.executionRecovery).toBeUndefined();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 90_000);

  it("does not record a next owner when the assignee belongs to another company", async () => {
    const f = await seed();
    const other = await seed();
    const repair = await f.suppress(() =>
      db.update(issues).set({ assigneeAgentId: other.agentId }).where(eq(issues.id, f.issueId)));
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: owner_changed" });
    expect(repair.resultJson?.executionRecovery).toBeUndefined();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 90_000);

  it("records the next owner when a person takes the task", async () => {
    const f = await seed();
    const repair = await f.suppress(() =>
      db.update(issues).set({ assigneeAgentId: null, assigneeUserId: "responsible-user" }).where(eq(issues.id, f.issueId)));
    expect(repair).toMatchObject({
      status: "cancelled", error: "Disposition repair suppressed: owner_changed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });
    await f.sweep();
    expect(await f.holds()).toEqual([]);
    expect(await f.issue()).toMatchObject({ status: "in_progress", assigneeUserId: "responsible-user" });
  }, 90_000);

  it("keeps a visible hold when the newer scheduled run belongs to a paused agent", async () => {
    const f = await seed();
    const otherRunId = randomUUID();
    const dueAt = new Date(Date.now() + 3_600_000);
    const repair = await f.suppress(async () => {
      await db.insert(heartbeatRuns).values({
        id: otherRunId, companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        status: "scheduled_retry", runtimeMode: "legacy", scheduledRetryAt: dueAt,
        scheduledRetryReason: "workspace_busy", contextSnapshot: { issueId: f.issueId }, responsibleUserId: "responsible-user",
      });
      await db.update(agents).set({ status: "paused", lifecycleHolds: ["manual"] }).where(eq(agents.id, f.agentId));
    });
    expect(repair).toMatchObject({ status: "cancelled", error: "Disposition repair suppressed: existing_execution" });
    await heartbeat.promoteDueScheduledRetries(new Date(dueAt.getTime() + 1));
    const other = await heartbeat.getRun(otherRunId);
    await db.update(agents).set({ status: "idle", lifecycleHolds: [] }).where(eq(agents.id, f.agentId));
    await f.sweep();
    expect({
      other: [other?.status, other?.errorCode],
      holds: (await f.holds()).map((hold) => [hold.ownerType, hold.outcome, hold.evidence.runId === repair.id]),
      task: (await f.issue()).status,
      live: (await f.runs()).filter((run) => ["queued", "running", "scheduled_retry"].includes(run.status)).length,
    }).toEqual({
      other: ["cancelled", "agent_not_invokable"], holds: [["board", "blocked", true]], task: "blocked", live: 0,
    });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 90_000);
});
