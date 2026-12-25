import { createHash } from "node:crypto";
import { companySecrets, environments, issues, projects, userSecretDefinitions, type agents, type Db } from "@corpforge/db";
import { agentHarnessType, aiRuntimeConnectionBindingSchema } from "@corpforge/shared";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { parseObject } from "../adapters/utils.js";
import { AI_AUTH_ENV_KEYS } from "./ai-connection-runtime.js";
import { aiConnectionService } from "./ai-connections.js";
import { parseIssueAssigneeAdapterOverrides, parseIssueExecutionWorkspaceSettings } from "./execution-workspace-policy.js";
import { instanceSettingsService } from "./instance-settings.js";
import { nativeTaskOverridesApply, resolveCorpforgeRunnerProviderProfile } from "./native-runtime/provider-profile.js";
import { configuredProviderModel, providerLimitIdentity, type ProviderLimitIdentity } from "./provider-limit-identity.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";

type Agent = typeof agents.$inferSelect;
type IssueOrigin = Pick<typeof issues.$inferSelect, "originKind" | "originId" | "originRunId">;
export type ScopedProviderEnv = { consumerType: "project" | "routine"; consumerId: string; env: Record<string, unknown> };
export type RoutineEnvReader = (companyId: string, issue: IssueOrigin | null) => Promise<{ routineId: string | null; env: unknown }>;

const EXTERNAL_ACCOUNT_PROVIDERS = ["openai_dot", "grok_bot", "muse"];
const CREDENTIAL_ENV_RE = /(?:^|_)(?:KEY|APIKEY|TOKEN|SECRET|O?AUTH|HOME|PROFILE|CONFIG|CREDENTIALS?|URL|ENDPOINT)(?:_|$)/i;
const UNRELATED_CREDENTIALS = new Set(["GH_TOKEN", "GITHUB_TOKEN"]);
const SESSION_CONFIG_KEYS = ["command", "agentCommand", "homeMode", "url", "baseUrl", "managedProfileId", "agentCoreProfileId"];

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) => nested && typeof nested === "object" && !Array.isArray(nested)
    ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a.localeCompare(b))) : nested);
}

export function providerCredentialEnv(env: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(parseObject(env)).filter(([key]) =>
    !UNRELATED_CREDENTIALS.has(key) && ((AI_AUTH_ENV_KEYS as readonly string[]).includes(key) || CREDENTIAL_ENV_RE.test(key))));
}

async function pinCredentialVersions(db: Db, companyId: string, userId: string | null, env: Record<string, unknown>) {
  const bindings = Object.values(env).map(parseObject);
  const secretIds = bindings.flatMap(binding => binding.type === "secret_ref" && typeof binding.secretId === "string" ? [binding.secretId] : []);
  const userKeys = bindings.flatMap(binding => binding.type === "user_secret_ref" && typeof binding.key === "string" ? [binding.key] : []);
  if (!secretIds.length && !userKeys.length) return env;
  const rows = await db.select({ id: companySecrets.id, version: companySecrets.latestVersion, userKey: userSecretDefinitions.key })
    .from(companySecrets).leftJoin(userSecretDefinitions, eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId))
    .where(and(eq(companySecrets.companyId, companyId), isNull(companySecrets.deletedAt), or(
      secretIds.length ? inArray(companySecrets.id, secretIds) : undefined,
      userKeys.length && userId ? and(eq(companySecrets.ownerUserId, userId), inArray(userSecretDefinitions.key, userKeys)) : undefined)));
  return Object.fromEntries(Object.entries(env).map(([key, value]) => {
    const binding = parseObject(value);
    if (binding.type !== "secret_ref" && binding.type !== "user_secret_ref") return [key, value];
    const stored = rows.find(row => binding.type === "secret_ref" ? row.id === binding.secretId : row.userKey === binding.key);
    return [key, { secret: stored?.id ?? binding.secretId ?? `${userId}:${String(binding.key)}`,
      version: typeof binding.version === "number" ? binding.version : stored?.version ?? null }];
  }));
}

export type ProviderAccount = { key: string };

export const managedProviderAccount = (companyId: string, grantId: string): ProviderAccount => ({ key: `grant:${companyId}:${grantId}` });

export async function resolveProviderAccount(db: Db, input: {
  agent: Agent;
  responsibleUserId: string | null;
  environmentId: string | null;
  scopedEnv?: unknown[];
}): Promise<ProviderAccount | null> {
  const { agent } = input;
  const config = parseObject(agent.adapterConfig);
  if (agent.adapterType === "corpforge_runner" && EXTERNAL_ACCOUNT_PROVIDERS.includes(String(config.provider))) return null;
  const configured = parseObject(agent.runtimeConfig).aiConnection;
  if (configured) {
    const binding = aiRuntimeConnectionBindingSchema.safeParse(configured);
    if (!binding.success || binding.data.mode === "router" || config.homeMode === "preconfigured") return null;
    const selected = await aiConnectionService(db).select({
      companyId: agent.companyId, userId: input.responsibleUserId, agentId: agent.id, adapterType: agent.adapterType,
      model: config.model, runnerProvider: config.provider, acpxAgent: config.acpxAgent, binding: binding.data,
    }).catch(() => null);
    const grantId = selected?.attribution.grantId;
    return grantId ? managedProviderAccount(agent.companyId, grantId) : null;
  }
  const [environment] = input.environmentId ? await db.select({ id: environments.id, driver: environments.driver,
    envVars: environments.envVars }).from(environments).where(eq(environments.id, input.environmentId)) : [];
  if (input.environmentId && !environment) return null;
  const environmentEnv = providerCredentialEnv(environment?.envVars);
  const placement = !environment || (environment.driver === "local" && !Object.keys(environmentEnv).length) ? "local" : environment.id;
  const model = typeof config.model === "string" && config.model.includes("/") ? config.model.split("/", 1)[0] : null;
  const env = Object.assign({}, environmentEnv, ...[config.env, ...(input.scopedEnv ?? [])].map(providerCredentialEnv)) as Record<string, unknown>;
  const session = createHash("sha256").update(canonical({
    harness: agentHarnessType(agent.adapterType, config), model, placement,
    env: await pinCredentialVersions(db, agent.companyId, input.responsibleUserId, env),
    config: Object.fromEntries(SESSION_CONFIG_KEYS.flatMap(key => config[key] == null ? [] : [[key, config[key]]])),
  })).digest("hex");
  return { key: `session:${agent.companyId}:${session}` };
}

export function taskProviderConfig(agent: Agent, merged: Record<string, unknown>): Record<string, unknown> {
  if (agent.adapterType !== "corpforge_runner") return merged;
  const base = parseObject(agent.adapterConfig);
  const config = { ...merged, provider: base.provider, acpxAgent: base.acpxAgent };
  try {
    return nativeTaskOverridesApply(resolveCorpforgeRunnerProviderProfile(base).backend, base) ? config : { ...config, model: base.model };
  } catch {
    return { ...config, model: base.model };
  }
}

export type TaskProvider = {
  agent: Agent;
  environmentId: string | null;
  scopedEnv: ScopedProviderEnv[];
  account: ProviderAccount | null;
  identity: ProviderLimitIdentity | null;
};

export async function resolveTaskProvider(db: Db, input: {
  agent: Agent; issueId: string | null; responsibleUserId: string | null; readRoutineEnv: RoutineEnvReader;
}): Promise<TaskProvider> {
  const { companyId } = input.agent;
  const [task] = input.issueId ? await db.select({ issue: issues, project: { id: projects.id, env: projects.env,
    environmentId: projects.environmentId, policy: projects.executionWorkspacePolicy } }).from(issues)
    .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, companyId)))
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, companyId))) : [];
  const overrides = task?.issue.assigneeAgentId === input.agent.id
    ? parseIssueAssigneeAdapterOverrides(task.issue.assigneeAdapterOverrides)?.adapterConfig : null;
  const agent = { ...input.agent, adapterConfig: taskProviderConfig(input.agent, { ...parseObject(input.agent.adapterConfig), ...overrides }) };
  const routine = await input.readRoutineEnv(companyId, task?.issue ?? null);
  const scopedEnv = ([["project", task?.project?.id, task?.project?.env], ["routine", routine.routineId, routine.env]] as const)
    .flatMap(([consumerType, consumerId, raw]) => {
      const env = providerCredentialEnv(raw);
      return consumerId && Object.keys(env).length ? [{ consumerType, consumerId, env }] : [];
    });
  const lowTrust = task && resolveCoreTrustPreset({ companyId, agent: { companyId, permissions: agent.permissions },
    project: task.project ? { companyId, executionWorkspacePolicy: task.project.policy } : null,
    issue: { companyId, executionPolicy: task.issue.executionPolicy } } as Parameters<typeof resolveCoreTrustPreset>[0]).kind === "low_trust_review";
  const environmentId = (lowTrust ? parseIssueExecutionWorkspaceSettings(task.issue.executionWorkspaceSettings, { includeEnvironmentId: true })?.environmentId : null)
    ?? task?.project?.environmentId ?? agent.defaultEnvironmentId ?? (await instanceSettingsService(db).get()).defaultEnvironmentId ?? null;
  const account = await resolveProviderAccount(db, { agent, responsibleUserId: input.responsibleUserId, environmentId,
    scopedEnv: scopedEnv.map(scope => scope.env) });
  return { agent, environmentId, scopedEnv, account, identity: providerLimitIdentity(account?.key, configuredProviderModel(agent.adapterConfig)) };
}
