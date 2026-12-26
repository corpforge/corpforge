import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, runUsageReceipts, type Db } from "@corpforge/db";
import { validatePrpEvent, type PrpEvent } from "../../vendor/corpforge-runner/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { persistUsageReceipt, replayUsageReceipts, spoolUsageReceipt, type UsageReceiptEnvelope } from "../usage-receipts.js";
import { createNativeUsageDelivery } from "./native-usage-delivery.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("native usage facts with characters Postgres rejects", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("native-usage-text-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });
  const seed = async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Usage text", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Producer", adapterType: "corpforge_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "running", runtimeMode: "native", costAccountingPending: true });
    return { companyId, agentId, runId, runnerInstanceId: randomUUID(), provider: { kind: "codex" as const, model: "test-model" },
      billing: { provider: "openai", biller: "openai", billingType: "metered_api" as const } };
  };
  const event = (input: { runId: string; runnerInstanceId: string }, sequence: number, type: string): PrpEvent => ({
    schema: "corpforge.prp.event.v1", schemaVersion: 1, sourceKind: "runner", sourceInstanceId: input.runnerInstanceId,
    sourceEventId: `usage-${sequence}`, sourceSeq: sequence, priority: 0, runId: input.runId,
    normalizedSessionId: "session-1", turnId: "turn-1", emittedAt: new Date().toISOString(), eventType: type,
    payload: type === "usage.reported" ? { runDeltaAvailable: true, runDeltaBasis: "run", runDelta: { inputTokens: 120, outputTokens: 10, providerCostUsd: 0.25 } } : {},
  } as PrpEvent);
  const loneHigh = String.fromCharCode(0xd83d), loneLow = String.fromCharCode(0xde80);
  const dirty = (value: string) => `${value}\u0000${loneHigh}-${loneLow}`;
  const receiptRows = (runId: string) => db.select().from(runUsageReceipts).where(eq(runUsageReceipts.runId, runId)).orderBy(runUsageReceipts.sequence);

  it("saves the clean form once across redelivery and a replacement receiver", async () => {
    const input = await seed();
    const started = event(input, 1, "turn.started"), report = event(input, 2, "usage.reported"), done = event(input, 3, "turn.completed");
    started.payload = { providerTurnId: dirty("provider-turn-🚀") };
    done.payload = { providerTurnId: dirty("provider-turn-🚀") };
    for (const item of [started, report, done]) {
      item.sourceEventId = dirty(item.sourceEventId);
      item.turnId = dirty("turn-1");
      expect(validatePrpEvent({ ...item, payload: {}, eventType: "turn.started" })).toMatchObject({ ok: true });
    }
    const delivery = await createNativeUsageDelivery(db, input);
    for (const item of [started, report, done]) {
      await delivery.capture(item);
      await delivery.capture(item);
    }
    const replacement = await createNativeUsageDelivery(db, input);
    for (const item of [started, report, done]) await replacement.capture(item);
    const rows = await receiptRows(input.runId);
    expect(rows.map(row => row.receiptJson.producerEvent)).toEqual([
      expect.objectContaining({ sourceEventId: "usage-1-", turnId: "turn-1-", providerTurnId: "provider-turn-🚀-" }),
      expect.objectContaining({ sourceEventId: "usage-2-", turnId: "turn-1-" }),
      expect.objectContaining({ sourceEventId: "usage-3-", turnId: "turn-1-", providerTurnId: "provider-turn-🚀-" }),
    ]);
    expect(rows.map(row => row.complete)).toEqual([false, false, true]);
    await expect(replacement.capture({ ...started, payload: { providerTurnId: dirty("another-turn") } }))
      .rejects.toThrow("native_usage_source_conflict");
  });

  it("saves a late report whose received turn identity the Runner copied from the provider", async () => {
    const owner = await seed();
    const sessionId = randomUUID(), runId = randomUUID();
    await db.update(heartbeatRuns).set({ nativeSessionId: sessionId, status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, owner.runId));
    await db.insert(heartbeatRuns).values({ id: runId, companyId: owner.companyId, agentId: owner.agentId, invocationSource: "on_demand",
      status: "running", runtimeMode: "native", nativeSessionId: sessionId, costAccountingPending: true });
    const current = { ...owner, runId };
    const late = event(current, 7, "usage.reported");
    const measurement = { inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, activeSeconds: 0, requests: 1, providerCostUsd: 0.05 };
    late.normalizedSessionId = sessionId;
    late.payload = { provider: "codex", model: "test-model", cumulative: measurement, runDeltaBasis: "run", runDeltaAvailable: false, runDelta: measurement,
      reconciliation: { reason: "accounting_reconciliation_required", receivedTurnId: dirty("provider-turn"), cumulative: measurement, priorOrigin: null } };
    expect(validatePrpEvent(late)).toMatchObject({ ok: true });
    await (await createNativeUsageDelivery(db, current)).capture(late);
    await (await createNativeUsageDelivery(db, current)).capture(late);
    const saved = (await receiptRows(owner.runId)).filter(row => row.receiptJson.lateDelta);
    expect(saved).toHaveLength(1);
    expect(saved[0].receiptJson).toMatchObject({ producerEvent: { usage: { reconciliation: { receivedTurnId: "provider-turn-" } } } });
  });

  it("uses the same clean form in the spool, its replay, and a direct save", async () => {
    const input = await seed();
    const envelope: UsageReceiptEnvelope = { schema: "corpforge/accounting-receipt/v1", id: randomUUID(), companyId: input.companyId, runId: input.runId,
      sourceId: randomUUID(), sequence: 1, receivedAt: new Date().toISOString(), adapterType: "corpforge_runner", receipt: { complete: false },
      producerEvent: { sourceEventId: dirty("usage-1"), turnId: dirty("turn-1"), eventType: "usage.reported", usage: { note: dirty("note") } } };
    const clean = { sourceEventId: "usage-1-", turnId: "turn-1-", eventType: "usage.reported", usage: { note: "note-" } };
    const root = mkdtempSync(resolve(tmpdir(), "native-usage-spool-"));
    try {
      const file = await spoolUsageReceipt(envelope, resolve(root, "current"));
      expect(JSON.parse(readFileSync(file, "utf8")).producerEvent).toEqual(clean);
      const earlier = resolve(root, "earlier");
      mkdirSync(earlier);
      writeFileSync(resolve(earlier, `${envelope.id}.json`), JSON.stringify(envelope));
      expect(await replayUsageReceipts(db, earlier)).toEqual({ replayed: 1, failed: 0 });
      expect(await replayUsageReceipts(db, resolve(root, "current"))).toEqual({ replayed: 1, failed: 0 });
      await persistUsageReceipt(db, envelope);
      expect((await receiptRows(input.runId)).map(row => row.receiptJson.producerEvent)).toEqual([clean]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
