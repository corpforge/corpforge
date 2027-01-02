import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, companySecrets, createDb, environments } from "@corpforge/db";
import { aiConnectionService } from "../services/ai-connections.js";
import { environmentService } from "../services/environments.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { resolveProviderAccount, resolveProviderModel, resolveTaskProvider } from "../services/provider-account.js";
import { secretService } from "../services/secrets.js";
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
    const model = async (adapterType: string, adapterConfig: Record<string, unknown>, options: {
      scopedEnv?: unknown[]; environmentId?: string; runtimeConfig?: Record<string, unknown>;
    } = {}) => {
      const [agent] = await db.insert(agents).values({ companyId, name: "Model agent", adapterType, adapterConfig, runtimeConfig: options.runtimeConfig ?? {} }).returning();
      return resolveProviderModel(db, { agent: agent!, environmentId: options.environmentId ?? null, scopedEnv: options.scopedEnv });
    };
    return { companyId, connect, account, model };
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

  describe("model", () => {
    const secret = { type: "secret_ref", secretId: randomUUID() };
    afterEach(() => { vi.unstubAllEnvs(); });

    it.each([["claude_local", "ANTHROPIC_MODEL"], ["gemini_local", "GEMINI_MODEL"], ["kimi_local", "KIMI_MODEL_NAME"]])("reads %s's variable from every place that can set it", async (type, name) => {
      vi.stubEnv(name, "");
      const { model } = await seedCompany();
      expect(await model(type, { env: { [name]: "from-agent" } })).toBe("from-agent");
      expect(await model(type, { env: { [name]: { type: "plain", value: "from-agent" } } })).toBe("from-agent");
      expect(await model(type, { env: { [name]: "from-agent" } }, { scopedEnv: [{ [name]: "from-project" }, null] })).toBe("from-project");
      expect(await model(type, { model: "explicit", env: { [name]: secret } })).toBe("explicit");
      expect(await model(type, { env: { [name]: secret } })).toBeNull();
      expect(await model(type, { env: { [name]: "from-agent" }, extraArgs: ["--model", "other"] })).toBeNull();
      const [environment] = await db.insert(environments).values({ name: `Remote ${type}`, driver: "ssh", envVars: { [name]: "from-environment" } }).returning();
      expect(await model(type, {}, { environmentId: environment!.id })).toBe("from-environment");
    });

    it("uses the host's variable only for local work", async () => {
      const { model } = await seedCompany();
      const [remote] = await db.insert(environments).values({ name: "Remote host", driver: "ssh" }).returning();
      const names = [["claude_local", "ANTHROPIC_MODEL", "claude-opus-5-5"], ["kimi_local", "KIMI_MODEL_NAME", "default"]] as const;
      for (const [type, name, fallback] of names) {
        vi.stubEnv(name, "from-host");
        expect(await model(type, {})).toBe("from-host");
        expect(await model(type, {}, { environmentId: remote!.id })).toBe(fallback);
      }
      vi.stubEnv("GEMINI_MODEL", "from-host");
      expect(await model("gemini_local", {})).toBeNull();
    });

    it("ignores the Claude variable that a managed connection removes", async () => {
      vi.stubEnv("ANTHROPIC_MODEL", "from-host");
      const { model } = await seedCompany();
      expect(await model("claude_local", { env: { ANTHROPIC_MODEL: "from-agent" } }, managed({ connectionId: randomUUID(), grantId: randomUUID() })))
        .toBe("claude-opus-5-5");
    });

    it("reads the Codex configuration variable", async () => {
      const { model } = await seedCompany();
      expect(await model("codex_local", {})).toBe("default");
      expect(await model("codex_local", { env: { CODEX_CONFIG: JSON.stringify({ model: "from-config" }) } })).toBe("from-config");
      expect(await model("codex_local", { env: { CODEX_CONFIG: secret } })).toBeNull();
      expect(await model("codex_local", { model: "explicit", env: { CODEX_CONFIG: secret } })).toBe("explicit");
    });
  });

  it("selects the environment that a run of the task uses", async () => {
    const { companyId } = await seedCompany();
    const settings = instanceSettingsService(db);
    const [agent] = await db.insert(agents).values({ companyId, name: "Environment agent", adapterType: "codex_local", adapterConfig: { model: "model-one" } }).returning();
    const provider = () => resolveTaskProvider(db, { agent: agent!, issueId: null, responsibleUserId: null, readRoutineEnv: async () => ({ routineId: null, env: null }) });
    const local = await environmentService(db).ensureLocalEnvironment();
    expect(await provider()).toMatchObject({ environmentId: local.id, identity: { model: "model-one" } });
    await settings.updateExperimental({ enableManagedSandboxOnly: true });
    try {
      expect(await provider()).toMatchObject({ environmentId: null, account: null, identity: null });
      const [sandbox] = await db.insert(environments).values({ name: `Managed ${companyId}`, driver: "sandbox", status: "active", config: { provider: "kubernetes" },
        metadata: { managedByCorpforge: true, managedKubernetesSandbox: true } }).returning();
      expect(await provider()).toMatchObject({ environmentId: sandbox!.id, identity: { model: "model-one" } });
      await settings.updateExperimental({ enableManagedSandboxOnly: false });
      await settings.updateGeneral({ executionMode: "kubernetes" });
      expect((await provider()).environmentId).toBe(sandbox!.id);
      await db.delete(environments).where(eq(environments.id, sandbox!.id));
      expect(await provider()).toMatchObject({ environmentId: null, account: null, identity: null });
    } finally {
      await settings.updateExperimental({ enableManagedSandboxOnly: false });
      await settings.updateGeneral({ executionMode: "any" });
    }
  });

  it("does not claim an account it cannot prove", async () => {
    const company = await seedCompany();
    expect(await company.account({ runtimeConfig: { aiConnection: { mode: "router", connectionId: "pool" } } })).toBeNull();
    expect(await company.account(managed({ connectionId: randomUUID(), grantId: randomUUID() }))).toBeNull();
    expect(await company.account({ adapterType: "corpforge_runner", adapterConfig: { provider: "openai_dot" } })).toBeNull();
  });

  it("ignores only the model in the Codex configuration variable", async () => {
    const { account } = await seedCompany();
    const key = async (config?: Record<string, unknown>, plain = false) => {
      const value = JSON.stringify(config);
      return (await account({ adapterConfig: { env: { OPENAI_API_KEY: "key", ...(config ? { CODEX_CONFIG: plain ? { type: "plain", value } : value } : {}) } } }))!.key;
    };
    expect(await key({ model: "model-one" })).toBe(await key({ model: "model-two" }));
    expect(await key({ model: "model-one" })).toBe(await key());
    expect(await key({ model: "model-one", model_provider: "azure" }, true)).toBe(await key({ model: "model-two", model_provider: "azure" }, true));
    expect(await key({ model: "model-one", model_provider: "azure" })).not.toBe(await key({ model: "model-one" }));
  });

  it("keeps the account when a saved credential only changes its format", async () => {
    const { account } = await seedCompany();
    const key = async (value: unknown) => (await account({ adapterConfig: { env: { OPENAI_API_KEY: value } } }))!.key;
    expect(await key("key")).toBe(await key({ type: "plain", value: "key" }));
    expect(await key("key")).not.toBe(await key("other"));
  });

  it("never uses the personal secret of another person", async () => {
    const { companyId } = await seedCompany();
    const vault = secretService(db);
    const definition = await vault.createUserSecretDefinition(companyId, { key: "openai_key", name: "OpenAI key", provider: "local_encrypted" }, { userId: "owner" });
    const [owned] = await db.insert(companySecrets).values({ companyId, key: `owned-${companyId}`, name: "Owned", provider: "local_encrypted", scope: "user", ownerUserId: "owner",
      userSecretDefinitionId: definition.id, latestVersion: 1 }).returning();
    const personal = { OPENAI_API_KEY: { type: "user_secret_ref", key: "openai_key" } };
    const key = async (responsibleUserId: string | null, env: Record<string, unknown>) => {
      const [agent] = await db.insert(agents).values({ companyId, name: "Personal agent", adapterType: "codex_local", adapterConfig: { env } }).returning();
      return (await resolveProviderAccount(db, { agent: agent!, responsibleUserId, environmentId: null }))?.key ?? null;
    };
    const shared = { ...personal, CODEX_ACCESS_TOKEN: { type: "secret_ref", secretId: owned!.id, version: 1 } };
    const keys = async () => ({ owner: await key("owner", personal), other: await key("other", personal), mixed: await key("other", shared), nobody: await key(null, personal) });
    const before = await keys();
    expect(before.nobody).toBeNull();
    expect(before.owner).not.toBe(before.other);
    await db.update(companySecrets).set({ latestVersion: 2 }).where(eq(companySecrets.id, owned!.id));
    const after = await keys();
    expect(after.owner).not.toBe(before.owner);
    expect(after).toMatchObject({ other: before.other, mixed: before.mixed, nobody: null });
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
