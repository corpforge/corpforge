import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb } from "@corpforge/db";
import { aiConnectionService } from "../services/ai-connections.js";
import { resolveProviderAccount } from "../services/provider-account.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping provider account tests: ${recoveryPostgresSupport.reason}`);

describePostgres("provider account identity", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("provider-account-");
    db = createDb(temporary.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID(), userId = `account-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Account user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Account fixture", issuePrefix: `A${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    const connect = (name: string) => aiConnectionService(db).save(companyId, userId, { provider: "openai", method: "api_key",
      ownership: "personal", name, apiKey: `fixture-${name}-${companyId}`, agentIds: [], allAgents: true }, `fixture-${name}-${companyId}`);
    const account = async (values: Partial<typeof agents.$inferInsert> = {}) => {
      const id = randomUUID();
      await db.insert(agents).values({ id, companyId, name: `Agent ${id.slice(0, 6)}`, adapterType: "codex_local", adapterConfig: {}, ...values });
      const [agent] = await db.select().from(agents).where(eq(agents.id, id));
      return resolveProviderAccount(db, { agent: agent!, responsibleUserId: userId, environmentId: null });
    };
    return { connect, account };
  }
  const managed = (grant: { connectionId: string; grantId: string }) => ({ runtimeConfig: { aiConnection: {
    provider: "openai", method: "api_key", mode: "delegated", connectionId: grant.connectionId, grantId: grant.grantId } } });

  it("shares a managed account only between agents that select the same grant", async () => {
    const company = await seedCompany();
    const [first, second] = [await company.connect("first"), await company.connect("second")];
    const account = await company.account(managed(first));
    expect(account).toMatchObject({ key: expect.stringContaining(first.grantId) });
    expect(await company.account(managed(first))).toEqual(account);
    expect((await company.account(managed(second)))?.key).not.toBe(account!.key);
    expect((await company.account())?.key).not.toBe(account!.key);
  });

  it("does not claim an account it cannot prove", async () => {
    const company = await seedCompany();
    expect(await company.account({ runtimeConfig: { aiConnection: { mode: "router", connectionId: "pool" } } })).toBeNull();
    expect(await company.account(managed({ connectionId: randomUUID(), grantId: randomUUID() }))).toBeNull();
    expect(await company.account({ adapterType: "corpforge_runner", adapterConfig: { provider: "openai_dot" } })).toBeNull();
  });

  it("separates sessions by harness, credential and company", async () => {
    const [company, other] = [await seedCompany(), await seedCompany()];
    const session = (await company.account())!.key;
    expect((await company.account({ adapterConfig: { model: "gpt-6.1-sol", env: { GH_TOKEN: "source" } } }))?.key).toBe(session);
    for (const values of [{ adapterType: "claude_local" }, { adapterConfig: { env: { OPENAI_API_KEY: "key" } } }, { adapterConfig: { env: { CODEX_HOME: "/other" } } }]) {
      expect((await company.account(values))?.key).not.toBe(session);
    }
    expect((await other.account())?.key).not.toBe(session);
  });
});
