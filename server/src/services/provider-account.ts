import { createHash } from "node:crypto";
import { companySecrets, environments, issues, projects, userSecretDefinitions, type agents, type Db } from "@corpforge/db";
import { agentHarnessType, aiRuntimeConnectionBindingSchema } from "@corpforge/shared";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { findActiveServerAdapter } from "../adapters/index.js";
import { parseObject } from "../adapters/utils.js";
import { AI_AUTH_ENV_KEYS } from "./ai-connection-runtime.js";
import { aiConnectionService } from "./ai-connections.js";
import { environmentService } from "./environments.js";
import { isExecutionForcedToKubernetes } from "./execution-allowlist.js";
import { ManagedSandboxUnavailableError, parseIssueAssigneeAdapterOverrides, parseIssueExecutionWorkspaceSettings, resolveExecutionWorkspaceEnvironmentId } from "./execution-workspace-policy.js";
import { instanceSettingsService } from "./instance-settings.js";
import { nativeTaskOverridesApply, resolveCorpforgeRunnerProviderProfile } from "./native-runtime/provider-profile.js";
import { projectHasWorkspace } from "./project-workspace-provider.js";
import { configuredProviderModel, DEFAULT_MODEL, providerLimitAccount, providerLimitIdentity, type ProviderLimitIdentity } from "./provider-limit-identity.js";
import type { RuntimeSecretManifestEntry } from "./secrets.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";

type Agent = typeof agents.$inferSelect;
type IssueOrigin = Pick<typeof issues.$inferSelect, "originKind" | "originId" | "originRunId">;
export type ScopedProviderEnv = { consumerType: "project" | "routine"; consumerId: string; env: Record<string, unknown> };
export type RoutineEnvReader = (companyId: string, issue: IssueOrigin | null) => Promise<{ routineId: string | null; env: unknown }>;

const EXTERNAL_ACCOUNT_PROVIDERS = ["openai_dot", "grok_bot", "muse"];
const CREDENTIAL_ENV_RE = /(?:^|_)(?:KEY|APIKEY|TOKEN|SECRET|O?AUTH|HOME|PROFILE|CONFIG|CREDENTIALS?|URL|ENDPOINT)(?:_|$)/i;
const UNRELATED_CREDENTIALS = new Set(["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_CONFIG_DIR"]);
const SESSION_CONFIG_KEYS = ["command", "agentCommand", "homeMode", "url", "baseUrl", "managedProfileId", "agentCoreProfileId"];

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) => nested && typeof nested === "object" && !Array.isArray(nested)
    ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a.localeCompare(b))) : nested);
}

const modelEnvKeys = (adapterType: string) => findActiveServerAdapter(adapterType)?.providerModel?.envKeys ?? [];

function providerCredentialEnv(adapterType: string, env: unknown): Record<string, unknown> {
  const modelKeys = modelEnvKeys(adapterType);
  return Object.fromEntries(Object.entries(parseObject(env)).filter(([key]) =>
    !UNRELATED_CREDENTIALS.has(key) && !key.startsWith("CORPFORGE_") && !modelKeys.includes(key)
    && ((AI_AUTH_ENV_KEYS as readonly string[]).includes(key) || CREDENTIAL_ENV_RE.test(key))));
}

function providerEnv(adapterType: string, env: unknown): Record<string, unknown> {
  const modelKeys = modelEnvKeys(adapterType);
  return { ...providerCredentialEnv(adapterType, env),
    ...Object.fromEntries(Object.entries(parseObject(env)).filter(([key]) => modelKeys.includes(key))) };
}

export type ProviderEnvironment = Pick<typeof environments.$inferSelect, "id" | "driver"> & { envVars: unknown };

const readEnvironment = async (db: Db, environmentId: string | null): Promise<ProviderEnvironment | undefined> => environmentId
  ? (await db.select({ id: environments.id, driver: environments.driver, envVars: environments.envVars })
    .from(environments).where(eq(environments.id, environmentId)))[0] : undefined;

function readEnvValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  const binding = parseObject(value);
  return binding.type === "plain" && typeof binding.value === "string" ? binding.value : null;
}

type UsedSecret = Pick<RuntimeSecretManifestEntry, "envKey" | "secretId" | "version">;

function pinUsedVersions(userId: string | null, env: Record<string, unknown>, usedSecrets: readonly UsedSecret[]) {
  return Object.fromEntries(Object.entries(env).map(([key, value]) => {
    const binding = parseObject(value);
    if (binding.type !== "secret_ref" && binding.type !== "user_secret_ref") return [key, value];
    const used = usedSecrets.findLast(entry => entry.envKey === key && (binding.type === "user_secret_ref" || entry.secretId === binding.secretId));
    return [key, { secret: used?.secretId ?? binding.secretId ?? `${userId}:${String(binding.key)}`, version: used?.version ?? null }];
  }));
}

async function pinCredentialVersions(db: Db, companyId: string, userId: string | null, env: Record<string, unknown>) {
  const bindings = Object.values(env).map(parseObject);
  const secretIds = bindings.flatMap(binding => binding.type === "secret_ref" && typeof binding.secretId === "string" ? [binding.secretId] : []);
  const userKeys = bindings.flatMap(binding => binding.type === "user_secret_ref" && typeof binding.key === "string" ? [binding.key] : []);
  if (!secretIds.length && !(userKeys.length && userId)) return env;
  const rows = await db.select({ id: companySecrets.id, version: companySecrets.latestVersion, userKey: userSecretDefinitions.key, ownerUserId: companySecrets.ownerUserId })
    .from(companySecrets).leftJoin(userSecretDefinitions, eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId))
    .where(and(eq(companySecrets.companyId, companyId), isNull(companySecrets.deletedAt), or(
      secretIds.length ? inArray(companySecrets.id, secretIds) : undefined,
      userKeys.length && userId ? and(eq(companySecrets.ownerUserId, userId), inArray(userSecretDefinitions.key, userKeys)) : undefined)));
  return Object.fromEntries(Object.entries(env).map(([key, value]) => {
    const binding = parseObject(value);
    if (binding.type !== "secret_ref" && binding.type !== "user_secret_ref") return [key, value];
    const stored = rows.find(row => binding.type === "secret_ref" ? row.id === binding.secretId : row.ownerUserId === userId && row.userKey === binding.key);
    return [key, { secret: stored?.id ?? binding.secretId ?? `${userId}:${String(binding.key)}`,
      version: typeof binding.version === "number" ? binding.version : stored?.version ?? null }];
  }));
}

export type ProviderAccount = { key: string };

export const managedProviderAccount = (companyId: string, grantId: string): ProviderAccount => ({ key: `grant:${companyId}:${grantId}` });

export async function resolveProviderAccount(db: Db, input: {
  agent: Agent;
  responsibleUserId: string | null | undefined;
  environmentId: string | null;
  environment?: ProviderEnvironment | null;
  scopedEnv?: unknown[];
  usedSecrets?: readonly UsedSecret[];
}): Promise<ProviderAccount | null> {
  const { agent } = input;
  const responsibleUserId = input.responsibleUserId ?? null;
  const config = parseObject(agent.adapterConfig);
  if (agent.adapterType === "corpforge_runner" && EXTERNAL_ACCOUNT_PROVIDERS.includes(String(config.provider))) return null;
  const configured = parseObject(agent.runtimeConfig).aiConnection;
  if (configured) {
    const binding = aiRuntimeConnectionBindingSchema.safeParse(configured);
    if (!binding.success || binding.data.mode === "router" || config.homeMode === "preconfigured") return null;
    const selected = await aiConnectionService(db).select({
      companyId: agent.companyId, userId: responsibleUserId, agentId: agent.id, adapterType: agent.adapterType,
      model: config.model, runnerProvider: config.provider, acpxAgent: config.acpxAgent, binding: binding.data,
    }).catch(() => null);
    const grantId = selected?.attribution.grantId;
    return grantId ? managedProviderAccount(agent.companyId, grantId) : null;
  }
  const environment = input.environment === undefined ? await readEnvironment(db, input.environmentId) : input.environment;
  if (input.environmentId && !environment) return null;
  const credentialEnv = (env: unknown) => providerCredentialEnv(agent.adapterType, env);
  const accountEnv = (env: Record<string, unknown>) => findActiveServerAdapter(agent.adapterType)?.providerModel?.accountEnv?.(env) ?? env;
  const environmentEnv = credentialEnv(environment?.envVars);
  const placement = !environment || (environment.driver === "local" && !Object.keys(accountEnv(environmentEnv)).length) ? "local" : environment.id;
  const model = typeof config.model === "string" && config.model.includes("/") ? config.model.split("/", 1)[0] : null;
  const env = Object.fromEntries(Object.entries(accountEnv(
    Object.assign({}, environmentEnv, ...[config.env, ...(input.scopedEnv ?? [])].map(credentialEnv)) as Record<string, unknown>,
  )).map(([key, value]) => [key, typeof value === "string" ? { type: "plain", value } : value]));
  if (!responsibleUserId && !input.usedSecrets && Object.values(env).some(value => parseObject(value).type === "user_secret_ref")) return null;
  const session = createHash("sha256").update(canonical({
    harness: agentHarnessType(agent.adapterType, config), model, placement,
    env: input.usedSecrets ? pinUsedVersions(responsibleUserId, env, input.usedSecrets)
      : await pinCredentialVersions(db, agent.companyId, responsibleUserId, env),
    config: Object.fromEntries(SESSION_CONFIG_KEYS.flatMap(key => config[key] == null ? [] : [[key, config[key]]])),
  })).digest("hex");
  return { key: `session:${agent.companyId}:${session}` };
}

export async function resolveProviderModel(db: Db, input: {
  agent: Agent;
  environmentId: string | null;
  environment?: ProviderEnvironment | null;
  scopedEnv?: unknown[];
}): Promise<string | null> {
  const { agent } = input;
  const config = parseObject(agent.adapterConfig);
  const configured = configuredProviderModel(config);
  const providerModel = findActiveServerAdapter(agent.adapterType)?.providerModel;
  if (!configured || !providerModel) return configured;
  const environment = input.environment === undefined ? await readEnvironment(db, input.environmentId) : input.environment;
  if (input.environmentId && !environment) return null;
  const managed = Boolean(parseObject(agent.runtimeConfig).aiConnection);
  const applies = ([key]: [string, unknown]) => !managed || !(AI_AUTH_ENV_KEYS as readonly string[]).includes(key);
  const env = Object.fromEntries([environment?.envVars, config.env, ...(input.scopedEnv ?? [])]
    .flatMap(layer => Object.entries(parseObject(layer)).filter(applies)).map(([key, value]) => [key, readEnvValue(value)]));
  const inheritedEnv = !environment || environment.driver === "local" ? Object.fromEntries(Object.entries(process.env).filter(applies)) : {};
  const model = providerModel.resolve({ config, env, inheritedEnv });
  return model === "" ? DEFAULT_MODEL : model;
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

async function selectRunEnvironmentId(db: Db, agent: Agent, selected: {
  lowTrustIssueEnvironmentId: string | null | undefined; projectEnvironmentId: string | null | undefined;
}): Promise<{ available: boolean; environmentId: string | null }> {
  if (agent.adapterType === "corpforge_runner" && parseObject(agent.adapterConfig).provider === "cursor_cloud") return { available: true, environmentId: null };
  const environmentsSvc = environmentService(db), instanceSettings = instanceSettingsService(db);
  const settings = await instanceSettings.get();
  const managedSandboxOnly = (await instanceSettings.getExperimental()).enableManagedSandboxOnly === true;
  if (isExecutionForcedToKubernetes({ executionMode: settings.general.executionMode, managedSandboxOnly })) {
    const kubernetes = await environmentsSvc.findKubernetesEnvironment(agent.companyId);
    return { available: kubernetes !== null, environmentId: kubernetes?.id ?? null };
  }
  try {
    const { environmentId } = resolveExecutionWorkspaceEnvironmentId({ ...selected, managedSandboxOnly,
      agentDefaultEnvironmentId: agent.defaultEnvironmentId, instanceDefaultEnvironmentId: settings.defaultEnvironmentId ?? null,
      localDefaultEnvironmentId: (await environmentsSvc.ensureLocalEnvironment(agent.companyId)).id,
      managedSandboxEnvironmentId: managedSandboxOnly ? (await environmentsSvc.findManagedSandboxEnvironment(agent.companyId))?.id ?? null : null });
    return { available: true, environmentId };
  } catch (error) {
    if (error instanceof ManagedSandboxUnavailableError) return { available: false, environmentId: null };
    throw error;
  }
}

export type TaskProvider = {
  agent: Agent;
  environmentId: string | null;
  scopedEnv: ScopedProviderEnv[];
  account: ProviderAccount | null;
  limitAccount: string | null;
  identity: ProviderLimitIdentity | null;
};

export async function resolveTaskProvider(db: Db, input: {
  agent: Agent; issueId: string | null; projectId?: string | null; responsibleUserId: string | null | undefined; readRoutineEnv: RoutineEnvReader;
}): Promise<TaskProvider> {
  const { companyId } = input.agent;
  const projectColumns = { id: projects.id, env: projects.env, environmentId: projects.environmentId, policy: projects.executionWorkspacePolicy };
  const [task] = input.issueId ? await db.select({ issue: issues, project: projectColumns }).from(issues)
    .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, companyId)))
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, companyId))) : [];
  const [taskless] = !task && input.projectId ? await db.select({ ...projectColumns, hasWorkspace: projectHasWorkspace(db, companyId) }).from(projects)
    .where(and(sql`${projects.id}::text = ${input.projectId}`, eq(projects.companyId, companyId))) : [];
  const project = task ? task.project : taskless;
  const overrides = task?.issue.assigneeAgentId === input.agent.id
    ? parseIssueAssigneeAdapterOverrides(task.issue.assigneeAdapterOverrides)?.adapterConfig : null;
  const agent = { ...input.agent, adapterConfig: taskProviderConfig(input.agent, { ...parseObject(input.agent.adapterConfig), ...overrides }) };
  const routine = await input.readRoutineEnv(companyId, task?.issue ?? null);
  const scopedEnv = ([["project", project?.id, project?.env], ["routine", routine.routineId, routine.env]] as const)
    .flatMap(([consumerType, consumerId, raw]) => {
      const env = providerEnv(agent.adapterType, raw);
      return consumerId && Object.keys(env).length ? [{ consumerType, consumerId, env }] : [];
    });
  const lowTrust = task && resolveCoreTrustPreset({ companyId, agent: { companyId, permissions: agent.permissions },
    project: task.project ? { companyId, executionWorkspacePolicy: task.project.policy } : null,
    issue: { companyId, executionPolicy: task.issue.executionPolicy } } as Parameters<typeof resolveCoreTrustPreset>[0]).kind === "low_trust_review";
  const { available, environmentId } = await selectRunEnvironmentId(db, agent, {
    lowTrustIssueEnvironmentId: lowTrust ? parseIssueExecutionWorkspaceSettings(task.issue.executionWorkspaceSettings, { includeEnvironmentId: true })?.environmentId : null,
    projectEnvironmentId: taskless && !taskless.hasWorkspace ? null : project?.environmentId,
  });
  if (!available) return { agent, environmentId, scopedEnv, account: null, limitAccount: null, identity: null };
  const provider = { agent, environmentId, scopedEnv: scopedEnv.map(scope => scope.env) };
  const account = await resolveProviderAccount(db, { ...provider, responsibleUserId: input.responsibleUserId });
  return { agent, environmentId, scopedEnv, account, limitAccount: providerLimitAccount(account?.key), identity: providerLimitIdentity(account?.key, await resolveProviderModel(db, provider)) };
}
