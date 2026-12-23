import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
} from "@corpforge/db";
import {
  registerServerAdapter,
  unregisterServerAdapter,
  type AdapterExecutionContext,
  type AdapterExecutionResult,
} from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { sanitizePostgresText } from "../services/heartbeat/run-output-sanitization.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("heartbeat adapter output Postgres sanitization", () => {
  const adapterType = "output_sanitization_test";
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const executeByAgent = new Map<
    string,
    (input: AdapterExecutionContext) => Promise<AdapterExecutionResult>
  >();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("heartbeat-output-sanitization-");
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({
      id: "sanitization-user",
      name: "Sanitization fixture sponsor",
      email: "sanitization-sponsor@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType,
      supportsLocalAgentJwt: false,
      execute: async (input) => executeByAgent.get(input.agent.id)!(input),
      testEnvironment: async () => ({
        adapterType,
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seed(
    execute: (input: AdapterExecutionContext) => Promise<AdapterExecutionResult>,
  ) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Sanitization fixture",
      issuePrefix: `S${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "sanitization-user",
      membershipRole: "operator",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Sanitization writer",
      adapterType,
      status: "idle",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Sanitization fixture issue",
      status: "todo",
      assigneeAgentId: agentId,
      responsibleUserId: "sanitization-user",
      issueNumber: 1,
    });
    executeByAgent.set(agentId, execute);
    return { companyId, agentId, issueId };
  }

  async function runFixture(fixture: Awaited<ReturnType<typeof seed>>) {
    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId: fixture.issueId },
      contextSnapshot: { issueId: fixture.issueId },
    });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, run!.id));
    expect(finished).toBeDefined();
    return finished!;
  }

  it("proves PostgreSQL jsonb rejects lone surrogates directly", async () => {
    const loneHigh = "🚀".slice(0, 1);
    const loneLow = "🚀".slice(1);
    await expect(
      db.execute(sql`select ${JSON.stringify({ value: loneHigh })}::jsonb`),
    ).rejects.toThrow();
    await expect(
      db.execute(sql`select ${JSON.stringify({ value: loneLow })}::jsonb`),
    ).rejects.toThrow();
  });

  it("persists a succeeded run when adapter toolResults contain NUL characters", async () => {
    const fixture = await seed(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      resultJson: {
        toolResults: [{ output: "\u0000N\u0000A\u0000M\u0000E\u0000" }],
      },
      summary: "Finished cleanly",
    }));

    const finished = await runFixture(fixture);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(finished.errorCode).toBeNull();
    expect(finished.resultJson).toMatchObject({
      toolResults: [{ output: "NAME" }],
      summary: "Finished cleanly",
    });
  });

  it("preserves provider quota error code, family, and retry time when output has NUL characters", async () => {
    const retryAt = "2030-04-22T21:00:00.000Z";
    const fixture = await seed(async () => ({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "provider_quota",
      errorFamily: "provider_quota",
      retryNotBefore: retryAt,
      errorMessage: "Quota exhausted\u0000 — resets later",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      resultJson: {
        toolResults: [{ output: "\u0000O\u0000U\u0000T\u0000" }],
        "\u0000key": "val\u0000ue",
      },
    }));

    const finished = await runFixture(fixture);
    expect(finished.status).toBe("failed");
    expect(finished.errorCode).toBe("provider_quota");
    expect(finished.error).toBe("Quota exhausted — resets later");
    expect(finished.resultJson).toMatchObject({
      errorFamily: "provider_quota",
      retryNotBefore: retryAt,
      providerQuotaRetryNotBefore: retryAt,
      toolResults: [{ output: "OUT" }],
      key: "value",
    });
    expect((finished.resultJson as Record<string, unknown>).failureCause).toBeUndefined();

    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, finished.id));
    expect(retries).toHaveLength(1);
    expect(retries[0]!.scheduledRetryAt).toEqual(new Date(retryAt));
  });

  it("sanitizes resultJson keys/values, excerpts, event messages, lone surrogates, and summary comments while keeping normal text and event payloads intact", async () => {
    const loneHigh = "🚀".slice(0, 1);
    const loneLow = "🚀".slice(1);
    const normalText = "Accents: áéíóúñüÁÉÍÓÚÑÜ\nTab:\tEmoji: 🚀🧪👋👨‍👩‍👧‍👦🇪🇸 CJK: 再開";
    const summaryWithBoundaryEmoji = `${"a".repeat(119)}🚀 done\u0000${loneHigh}-${loneLow} ${normalText}`;
    const expectedSummary = `${"a".repeat(119)}🚀 done- ${normalText}`;

    const fixture = await seed(async (input) => {
      await input.onLog("stdout", `out\u0000${loneHigh} ${normalText}\n`);
      await input.onLog("stderr", `err\u0000${loneLow} ${normalText}\n`);
      await input.onEvent?.({
        eventType: "assistant",
        stream: "stdout",
        level: "info",
        message: `event\u0000${loneHigh} ${normalText}`,
        payload: {
          content: `raw\u0000${loneHigh}-${loneLow}payload`,
          normal: normalText,
        },
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        resultJson: {
          [`\u0000nested${loneHigh}Key`]: {
            [`inner${loneLow}Key\u0000`]: `value\u0000${loneHigh}-${loneLow}`,
          },
          normal: normalText,
          literalEscape: "virtual:\\u0000file.js",
        },
        summary: summaryWithBoundaryEmoji,
      };
    });

    const finished = await runFixture(fixture);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(finished.stdoutExcerpt!.endsWith(`out ${normalText}\n`)).toBe(true);
    expect(sanitizePostgresText(finished.stdoutExcerpt!)).toBe(finished.stdoutExcerpt);
    expect(finished.stdoutExcerpt).not.toContain("\u0000");
    expect(finished.stderrExcerpt).toBe(`err ${normalText}\n`);
    expect(sanitizePostgresText(finished.stderrExcerpt!)).toBe(finished.stderrExcerpt);
    expect(finished.resultJson).toMatchObject({
      nestedKey: {
        innerKey: "value-",
      },
      normal: normalText,
      literalEscape: "virtual:\\u0000file.js",
      summary: expectedSummary,
    });

    const events = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, finished.id));
    const assistantEvent = events.find((event) => event.eventType === "assistant");
    expect(assistantEvent).toBeDefined();
    expect(assistantEvent!.message).toBe(`event ${normalText}`);
    expect(assistantEvent!.payload).toEqual({
      content: `raw\u0000${loneHigh}-${loneLow}payload`,
      normal: normalText,
    });

    const decision = (
      finished.resultJson as { presentationDecision?: { commentId?: string | null } } | null
    )?.presentationDecision;
    expect(decision?.commentId).toBeTruthy();
    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.id, decision!.commentId!));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toBe(expectedSummary);

    const activities = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.runId, finished.id));
    const commentActivity = activities.find(
      (entry) => entry.action === "issue.comment_added",
    );
    expect(commentActivity).toBeDefined();
    const bodySnippet =
      (commentActivity!.details as { bodySnippet?: string } | null)?.bodySnippet ?? "";
    expect(sanitizePostgresText(bodySnippet)).toBe(bodySnippet);
  });

  it("sanitizes a final agent message read from preserved event payloads before posting the issue comment", async () => {
    const loneHigh = "🚀".slice(0, 1);
    const fixture = await seed(async (input) => {
      await input.onEvent?.({
        eventType: "item.completed",
        stream: "stdout",
        level: "info",
        message: `completed\u0000${loneHigh}`,
        payload: {
          prpEvent: {
            sourceEventId: "evt-final-1",
            payload: {
              kind: "agentMessage",
              channel: "final",
              text: `Reply\u0000${loneHigh} with accents áéíóú and 🚀`,
            },
          },
        },
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        resultJson: {},
      };
    });

    const finished = await runFixture(fixture);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    const decision = (finished.resultJson as { presentationDecision?: { commentId?: string | null } } | null)
      ?.presentationDecision;
    expect(decision?.commentId).toBeTruthy();
    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.id, decision!.commentId!));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toBe("Reply with accents áéíóú and 🚀");
    const events = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, finished.id));
    const itemEvent = events.find((event) => event.eventType === "item.completed");
    expect(itemEvent?.message).toBe("completed");
    expect(itemEvent?.payload).toMatchObject({
      prpEvent: {
        payload: {
          text: `Reply\u0000${loneHigh} with accents áéíóú and 🚀`,
        },
      },
    });
  });

  it("sanitizes thrown adapter errors containing NUL characters and lone surrogates", async () => {
    const loneHigh = "🧪".slice(0, 1);
    const fixture = await seed(async (input) => {
      await input.onLog("stderr", `boom\u0000${loneHigh}\n`);
      throw new Error(`crash\u0000${loneHigh} detail`);
    });

    const finished = await runFixture(fixture);
    expect(finished.status).toBe("failed");
    expect(finished.error).toBe("crash detail");
    expect(finished.stderrExcerpt).toBe("boom\n");
    const events = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, finished.id));
    const errorEvent = events.find((event) => event.eventType === "error");
    expect(errorEvent?.message).toBe("crash detail");
  });
});
