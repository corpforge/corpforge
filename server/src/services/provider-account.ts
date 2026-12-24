import { createHash } from "node:crypto";
import { environments, type agents, type Db } from "@corpforge/db";
import { agentHarnessType, aiRuntimeConnectionBindingSchema } from "@corpforge/shared";
import { eq } from "drizzle-orm";
import { parseObject } from "../adapters/utils.js";
import { recordedProviderAccount } from "./agent-provider-rate-limits.js";
import { AI_AUTH_ENV_KEYS } from "./ai-connection-runtime.js";
import { aiConnectionService } from "./ai-connections.js";

const EXTERNAL_ACCOUNT_PROVIDERS = ["openai_dot", "grok_bot", "muse"];
const CREDENTIAL_ENV_RE = /(?:^|_)(?:KEY|APIKEY|TOKEN|SECRET|O?AUTH|HOME|PROFILE|CONFIG|CREDENTIALS?|URL|ENDPOINT)(?:_|$)/i;
const UNRELATED_CREDENTIALS = new Set(["GH_TOKEN", "GITHUB_TOKEN"]);
const SESSION_CONFIG_KEYS = ["command", "agentCommand", "homeMode", "url", "baseUrl", "managedProfileId", "agentCoreProfileId"];

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) => nested && typeof nested === "object" && !Array.isArray(nested)
    ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a.localeCompare(b))) : nested);
}

function credentialEnv(env: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(parseObject(env)).filter(([key]) =>
    !UNRELATED_CREDENTIALS.has(key) && ((AI_AUTH_ENV_KEYS as readonly string[]).includes(key) || CREDENTIAL_ENV_RE.test(key))));
}

export type ProviderAccount = { key: string; recordedAs: string };

export async function resolveProviderAccount(db: Db, input: {
  agent: typeof agents.$inferSelect;
  responsibleUserId: string | null;
  environmentId: string | null;
}): Promise<ProviderAccount | null> {
  const { agent } = input;
  const config = parseObject(agent.adapterConfig);
  if (agent.adapterType === "corpforge_runner" && EXTERNAL_ACCOUNT_PROVIDERS.includes(String(config.provider))) return null;
  const configured = parseObject(agent.runtimeConfig).aiConnection;
  if (configured) {
    const binding = aiRuntimeConnectionBindingSchema.safeParse(configured);
    if (!binding.success || binding.data.mode === "router") return null;
    const selected = await aiConnectionService(db).select({
      companyId: agent.companyId, userId: input.responsibleUserId, agentId: agent.id, adapterType: agent.adapterType,
      model: config.model, runnerProvider: config.provider, acpxAgent: config.acpxAgent, binding: binding.data,
    }).catch(() => null);
    const grantId = selected?.attribution.grantId;
    return grantId ? { key: `grant:${agent.companyId}:${grantId}`, recordedAs: recordedProviderAccount(grantId) } : null;
  }
  const [environment] = input.environmentId ? await db.select({ id: environments.id, driver: environments.driver,
    envVars: environments.envVars }).from(environments).where(eq(environments.id, input.environmentId)) : [];
  if (input.environmentId && !environment) return null;
  const environmentEnv = credentialEnv(environment?.envVars);
  const placement = !environment || (environment.driver === "local" && !Object.keys(environmentEnv).length) ? "local" : environment.id;
  const model = typeof config.model === "string" && config.model.includes("/") ? config.model.split("/", 1)[0] : null;
  const session = createHash("sha256").update(canonical({
    harness: agentHarnessType(agent.adapterType, config), model, placement,
    env: { ...environmentEnv, ...credentialEnv(config.env) },
    config: Object.fromEntries(SESSION_CONFIG_KEYS.flatMap(key => config[key] == null ? [] : [[key, config[key]]])),
  })).digest("hex");
  return { key: `session:${agent.companyId}:${session}`, recordedAs: recordedProviderAccount(null) };
}
