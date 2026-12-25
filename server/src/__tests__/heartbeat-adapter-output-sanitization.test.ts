import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  runUsageReceipts,
  type Db,
} from "@corpforge/db";
import {
  registerServerAdapter,
  unregisterServerAdapter,
  type AdapterExecutionContext,
  type AdapterExecutionResult,
} from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { agentIdentityService } from "../services/agent-identity.js";
import { sanitizePostgresText, sanitizePostgresValue } from "../services/heartbeat/run-output-sanitization.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createRunUsageRecorder, replayUsageReceipts } from "../services/usage-receipts.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.mock("../services/agent-identity.js", async (original) => ({
  ...(await original<typeof import("../services/agent-identity.js")>()),
  supportsManagedAgentIdentity: () => true,
}));

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("heartbeat adapter output Postgres sanitization", () => {
  const adapterType = "output_sanitization_test";
  const operatorName = "sanitizationoperator";
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const executeByAgent = new Map<
    string,
    (input: AdapterExecutionContext) => Promise<AdapterExecutionResult>
  >();

  beforeAll(async () => {
    vi.stubEnv("USER", operatorName);
    temporary = await startEmbeddedPostgresTestDatabase("heartbeat-output-sanitization-");
    db = createDb(temporary.connectionString);
    await db.insert(authUsers).values({
      id: "sanitization-user",
      name: "Sanitization fixture sponsor",
      email: "sanitization-sponsor@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await instanceSettingsService(db).updateGeneral({ censorUsernameInLogs: true });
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
    vi.unstubAllEnvs();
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

  it("hides secrets split by separators in stored event payloads and keeps other payload text exact", async () => {
    const token = ["gh", "p_"].join("") + "A1b2C3d4".repeat(4);
    const splitKey = "api\u0000Key";
    const splitFlag = "--tok\u0000en";
    const harmless = "\u0000plain\ud800 text 🚀";
    let privateLine = "";
    const fixture = await seed(async (input) => {
      const companyAgent = { companyId: input.agent.companyId, agentId: input.agent.id };
      const identity = await agentIdentityService(db).ensureAgentIdentity(companyAgent.companyId, companyAgent.agentId);
      privateLine = identity.privateKeyPem.split("\n")[1]!;
      await input.onEvent?.({
        eventType: "assistant",
        payload: {
          output: `${token.slice(0, 12)}\u0000${token.slice(12)}`,
          [splitKey]: "opaque-key-value",
          argv: [splitFlag, "opaque-flag-value"],
          identity: `before\u0000 ${[...privateLine].join("\u0000")} after`,
          harmless,
        },
      });
      return { exitCode: 0, signal: null, timedOut: false, resultJson: {}, summary: "Done" };
    });

    const finished = await runFixture(fixture);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
    const payload = events.find((event) => event.eventType === "assistant")!.payload!;
    expect(payload).toEqual({
      output: "***REDACTED***",
      [splitKey]: "***REDACTED***",
      argv: [splitFlag, "***REDACTED***"],
      identity: "before\u0000 ***REDACTED*** after",
      harmless,
    });
    const clean = JSON.stringify(sanitizePostgresValue(payload));
    for (const secret of [token, privateLine, "opaque-key-value", "opaque-flag-value"]) {
      expect(secret).not.toBe("");
      expect(clean).not.toContain(secret);
    }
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

  const separators = [
    ["a NUL character", "\u0000"],
    ["a lone high surrogate", "🚀".slice(0, 1)],
    ["a lone low surrogate", "🚀".slice(1)],
  ] as const;

  function splitWith(value: string, separator: string) {
    const middle = Math.floor(value.length / 2);
    return `${value.slice(0, middle)}${separator}${value.slice(middle)}`;
  }

  function identitySecret(input: AdapterExecutionContext) {
    const secret = input.agentIdentity?.privateKeyPem
      .split(/\r?\n/)
      .find((line) => line && !line.startsWith("-----"));
    expect(secret).toBeTruthy();
    return secret!;
  }

  it.each(separators)("redacts secrets split by %s in every cleaned column", async (_name, separator) => {
    let secret = "";
    const fixture = await seed(async (input) => {
      secret = identitySecret(input);
      const leaked = `${splitWith(secret, separator)} by ${splitWith(operatorName, separator)} end`;
      await input.onLog("stdout", `out ${leaked}\n`);
      await input.onLog("stderr", `err ${leaked}\n`);
      await input.onEvent?.({
        eventType: "assistant",
        stream: "stdout",
        level: "info",
        message: `event ${leaked}`,
      });
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorMessage: `failed ${leaked}`,
        resultJson: { output: leaked, nested: [{ output: leaked }] },
      };
    });

    const finished = await runFixture(fixture);
    expect(finished.status).toBe("failed");
    const events = await db
      .select()
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, finished.id));
    const message = events.find((event) => event.eventType === "assistant")?.message;
    for (const text of [finished.error, finished.stdoutExcerpt, finished.stderrExcerpt, message]) {
      expect(text).toContain(" end");
      expect(text).not.toContain(secret);
      expect(text).not.toContain(operatorName);
    }
    expect(JSON.stringify(finished.resultJson)).toContain(" end");
    expect(JSON.stringify(finished.resultJson)).not.toContain(secret);
  });

  it.each(separators)("redacts secrets split by %s in a thrown adapter error", async (_name, separator) => {
    let secret = "";
    const fixture = await seed(async (input) => {
      secret = identitySecret(input);
      throw new Error(`crash ${splitWith(secret, separator)} by ${splitWith(operatorName, separator)} end`);
    });

    const finished = await runFixture(fixture);
    expect(finished.status).toBe("failed");
    expect(finished.error).toContain(" end");
    const persisted = JSON.stringify([finished.error, finished.resultJson]);
    expect(persisted).not.toContain(secret);
    expect(persisted).not.toContain(operatorName);
  });

  it("redacts a split secret in the comment built from a preserved event payload", async () => {
    let secret = "";
    const fixture = await seed(async (input) => {
      secret = identitySecret(input);
      await input.onEvent?.({
        eventType: "item.completed",
        stream: "stdout",
        level: "info",
        message: "completed",
        payload: {
          prpEvent: {
            sourceEventId: "evt-final-secret",
            payload: {
              kind: "agentMessage",
              channel: "final",
              text: `Reply ${splitWith(secret, "\u0000")} by ${splitWith(operatorName, "\u0000")} end`,
            },
          },
        },
      });
      return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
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
    expect(comments[0]!.body).toContain(" end");
    expect(comments[0]!.body).not.toContain(secret);
    expect(comments[0]!.body).not.toContain(operatorName);
  });

  it("keeps an emoji and redacts a secret that arrive split between two output chunks", async () => {
    let secret = "";
    const fixture = await seed(async (input) => {
      secret = identitySecret(input);
      const middle = Math.floor(secret.length / 2);
      await input.onLog("stdout", `start ${"🚀".slice(0, 1)}`);
      await input.onLog("stderr", "other stream\n");
      await input.onLog("stdout", `${"🚀".slice(1)} ${secret.slice(0, middle)}\u0000`);
      await input.onLog("stdout", `\u0000${secret.slice(middle)} end\n`);
      return { exitCode: 0, signal: null, timedOut: false };
    });

    const finished = await runFixture(fixture);
    expect(finished.stdoutExcerpt).toContain("start 🚀 ");
    expect(finished.stdoutExcerpt).toContain(" end\n");
    expect(finished.stdoutExcerpt).not.toContain(secret);
    expect(finished.stderrExcerpt).toBe("other stream\n");
  });

  it("persists both values when cleaned keys collide, also in nested objects", async () => {
    const fixture = await seed(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      resultJson: {
        "\u0000name": "second",
        name: "first",
        nested: [{ "\u0000id": "b", "i\u0000d": "c", id: "a" }],
      },
    }));

    const finished = await runFixture(fixture);
    expect(finished.resultJson).toMatchObject({
      name: "first",
      duplicate_2_name: "second",
      nested: [{ id: "a", duplicate_2_id: "b", duplicate_3_id: "c" }],
    });
  });

  it("completes the run and records its cost when usage receipts contain NUL characters", async () => {
    const usage = {
      usage: { inputTokens: 10, outputTokens: 4 },
      costUsd: 0.25,
      provider: "te\u0000st",
      model: "mod\u0000el",
      providerRequestId: "req\u0000-1",
    };
    const fixture = await seed(async (input) => {
      await input.onUsage?.({ ...usage, complete: true });
      return { exitCode: 0, signal: null, timedOut: false, ...usage };
    });

    const finished = await runFixture(fixture);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    const receipts = await db
      .select()
      .from(runUsageReceipts)
      .where(eq(runUsageReceipts.runId, finished.id));
    expect(receipts.length).toBeGreaterThanOrEqual(2);
    for (const receipt of receipts) {
      expect(receipt.receiptJson).toMatchObject({
        receipt: { provider: "test", model: "model", providerRequestId: "req-1" },
      });
    }
    const costs = await db
      .select()
      .from(costEvents)
      .where(eq(costEvents.heartbeatRunId, finished.id));
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({
      provider: "test",
      model: "model",
      providerRequestId: "req-1",
      inputTokens: 10,
      outputTokens: 4,
    });
  });

  it("spools a clean usage receipt to disk and replays receipts spooled before cleaning existed", async () => {
    const fixture = await seed(async () => ({ exitCode: 0, signal: null, timedOut: false }));
    const [run] = await db
      .insert(heartbeatRuns)
      .values({ companyId: fixture.companyId, agentId: fixture.agentId, status: "running" })
      .returning();
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "usage-sanitization-"));
    let offline = false;
    const proxy = new Proxy(db, {
      get(target, property) {
        if (property === "transaction" && offline) {
          return () => Promise.reject(new Error("Database unavailable"));
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Db;
    try {
      const recorder = await createRunUsageRecorder(
        proxy,
        { companyId: fixture.companyId, runId: run!.id, adapterType },
        directory,
      );
      offline = true;
      await recorder.capture({
        usage: { inputTokens: 1, outputTokens: 1 },
        provider: "te\u0000st",
        model: "model",
        complete: true,
      });
      const [name] = (await fs.readdir(directory)).filter((entry) => entry.endsWith(".json"));
      const file = path.join(directory, name!);
      const spooled = JSON.parse(await fs.readFile(file, "utf8"));
      expect(spooled.receipt.provider).toBe("test");
      spooled.receipt.provider = "te\u0000st";
      await fs.writeFile(file, JSON.stringify(spooled));
      expect(await replayUsageReceipts(db, directory)).toEqual({ replayed: 1, failed: 0 });
      const [receipt] = await db
        .select()
        .from(runUsageReceipts)
        .where(eq(runUsageReceipts.runId, run!.id));
      expect(receipt!.receiptJson).toMatchObject({ receipt: { provider: "test" } });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
