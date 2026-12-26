import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@corpforge/db";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false,
  errorMessage: null, summary: "Recovered.", provider: "test", model: "test-model" })));
vi.mock("../adapters/index.ts", async () => ({
  ...await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts"),
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })),
}));

import { heartbeatService, persistHeartbeatRunProcessMetadata } from "../services/heartbeat.js";
import { currentProcessSpaceHash, UNKNOWN_PROCESS_SPACE } from "../services/controller-process-identity.js";
import * as hotRestart from "../services/hot-restart.js";

const support = await getEmbeddedPostgresTestSupport();
const DEAD_PID = 2_000_000_004;
const RECORDED_AT = new Date("2026-12-24T09:00:00.000Z");

(support.supported ? describe : describe.skip)("lost child process after a server restart", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const children = new Set<ChildProcess>();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("windows-process-recovery-");
    db = createDb(database.connectionString);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Responsible User",
      email: "responsible-user@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const child of children) await stop(child);
    children.clear();
  });
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function startChild() {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore", windowsHide: true });
    children.add(child);
    await once(child, "spawn");
    return child;
  }

  async function stop(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }

  async function seedRunning(recorded: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), wakeupRequestId = randomUUID(), issueId = randomUUID();
    const issuePrefix = `W${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "CorpForge", issuePrefix,
      defaultResponsibleUserId: "responsible-user", requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId, agentId, source: "assignment",
      triggerDetail: "system", reason: "issue_assigned", payload: { issueId }, status: "claimed", runId, claimedAt: RECORDED_AT });
    await db.insert(issues).values({ id: issueId, companyId, title: "Continue after a restart", status: "in_progress",
      priority: "medium", assigneeAgentId: agentId, responsibleUserId: "responsible-user", issueNumber: 1, identifier: `${issuePrefix}-1` });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
      status: "running", wakeupRequestId, contextSnapshot: { issueId }, nextEventSeq: 2, startedAt: RECORDED_AT, updatedAt: RECORDED_AT,
      processPid: DEAD_PID, processGroupId: null, processStartedAt: RECORDED_AT, processHostHash: currentProcessSpaceHash(), ...recorded });
    await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: 1, eventType: "adapter.invoke",
      payload: { adapterType: "codex_local" } });
    await db.update(issues).set({ checkoutRunId: runId, executionRunId: runId }).where(eq(issues.id, issueId));
    return { companyId, runId };
  }

  const readRun = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  const retriesOf = (companyId: string, runId: string) => db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, runId)));

  async function expectLostAndRetried({ companyId, runId }: { companyId: string; runId: string }) {
    expect((await heartbeatService(db).reapOrphanedRuns()).runIds).toContain(runId);
    expect(await readRun(runId)).toMatchObject({ status: "failed", errorCode: "process_lost" });
    expect(await retriesOf(companyId, runId)).toHaveLength(1);
  }

  async function expectHeld({ companyId, runId }: { companyId: string; runId: string }, message: string) {
    expect((await heartbeatService(db).reapOrphanedRuns()).runIds).not.toContain(runId);
    const run = await readRun(runId);
    expect(run).toMatchObject({ status: "running", errorCode: "process_detached" });
    expect(run.error).toContain(message);
    expect(await retriesOf(companyId, runId)).toHaveLength(0);
  }

  it("names a readable process space on this platform", () => {
    expect(currentProcessSpaceHash()).toMatch(/^[0-9a-f]{32}$/);
  });

  it("ends a run whose process no longer exists and schedules its retry", async () => {
    await expectLostAndRetried(await seedRunning());
  });

  it("ends a run whose PID now belongs to a later process", async () => {
    const other = await startChild();
    vi.spyOn(hotRestart, "readProcessStartedAt").mockResolvedValue(new Date(RECORDED_AT.getTime() + 60_000).toISOString());
    await expectLostAndRetried(await seedRunning({ processPid: other.pid! }));
  });

  it("keeps a run whose process is still alive", async () => {
    const child = await startChild();
    vi.spyOn(hotRestart, "readProcessStartedAt").mockResolvedValue(RECORDED_AT.toISOString());
    await expectHeld(await seedRunning({ processPid: child.pid! }), `child pid ${child.pid} is still alive`);
  });

  it("keeps a run whose process start time cannot be read", async () => {
    const child = await startChild();
    vi.spyOn(hotRestart, "readProcessStartedAt").mockRejectedValue(new Error("powershell timed out"));
    await expectHeld(await seedRunning({ processPid: child.pid! }), "pid_start_unreadable");
  });

  it.each([
    ["another computer", "0123456789abcdef0123456789abcdef", "different_process_space"],
    ["a release that saved no readable process space", UNKNOWN_PROCESS_SPACE, "unknown_process_space"],
  ])("never checks a PID saved by %s", async (_label, processHostHash, reason) => {
    const seeded = await seedRunning({ processHostHash });
    const kill = vi.spyOn(process, "kill");
    const read = vi.spyOn(hotRestart, "readProcessStartedAt");
    await expectHeld(seeded, reason);
    expect(kill.mock.calls.filter(([pid]) => pid === DEAD_PID)).toEqual([]);
    expect(read.mock.calls.filter(([pid]) => pid === DEAD_PID)).toEqual([]);
  });

  it("ends a run by itself after its real process dies and a new controller starts", async () => {
    const child = await startChild();
    const seeded = await seedRunning({ processPid: null, processStartedAt: null, processHostHash: null });
    await persistHeartbeatRunProcessMetadata(db, seeded.runId, { pid: child.pid!, processGroupId: null,
      startedAt: new Date().toISOString(), targetKind: "local" });
    const recorded = await readRun(seeded.runId);
    await expectHeld(seeded, `child pid ${child.pid} is still alive`);

    vi.resetModules();
    const restarted = await import("../services/controller-process-identity.js");
    const current = await import("../services/run-process-owner.js");
    expect(restarted.currentProcessSpaceHash()).toBe(recorded.processHostHash);
    expect(await current.proveRunProcessGone(recorded, "test")).toMatchObject({ verdict: "alive", reason: "pid_alive" });

    await stop(child);
    expect(await current.proveRunProcessGone(recorded, "test")).toMatchObject({ verdict: "gone", reason: "pid_dead" });
    await expectLostAndRetried(seeded);
  });
});
