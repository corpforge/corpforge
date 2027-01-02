import { unprocessable } from "../errors.js";
import { connectionIntentService } from "./connection-intents.js";
import { readAiConnectionConfigurationFailure } from "./ai-connection-configuration-failure.js";
import { logger } from "../middleware/logger.js";
import { createHmac } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { agents, companies, companySecrets, type Db } from "@corpforge/db";
import type { AdapterEnvironmentTestResult } from "@corpforge/adapter-utils";
import { ADAPTER_AUTH_MISSING_CHECK_CODE, aiRuntimeConnectionBindingSchema } from "@corpforge/shared";
import { isForbiddenConfigEnvKey, parseObject } from "@corpforge/adapter-utils/server-utils";
import { requireServerAdapter } from "../adapters/index.js";
import { agentEnvironmentTestService } from "./agent-environment-test.js";
import { aiConnectionRouterService } from "./ai-connection-router.js";
import { aiConnectionService } from "./ai-connections.js";
import { withManagedAiProbe, stripAiAuthBindings } from "./ai-connection-runtime.js";
import { PLUGIN_RUNNER_AI_CONNECTION_REQUIRED, pluginEnvironmentRunnerTaskDriver, pluginRunnerAiConnectionRequiredFailure } from "./plugin-runner-ai-connection.js";
import { environmentService } from "./environments.js";
import { secretService, type RuntimeSecretManifestEntry } from "./secrets.js";
import { instanceSettingsService } from "./instance-settings.js";
import { assertProviderApiPlacementPolicy, resolveProviderApiPlacement } from "./native-runtime/provider-api-placement.js";
import { museRunnerBroker } from "./muse-runner-broker.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "./runner-revision-mismatch.js";
import { dotRunnerBroker } from "./dot-runner-broker.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { LifecycleAgent } from "../modules/agent-lifecycle/index.js";
import { resolveDecisionSigningSecret } from "./decision-signing.js";
import { sandboxBinding } from "./environment-probe.js";
import { serverVersion } from "../version.js";

/**
 * Digest of what a passed harness test proves: the agent's fully resolved
 * effective configuration (every value the test used, including cwd and
 * resolved credentials), the AI account and credential generation it selected,
 * its environment, and the runner image it ran in. Keyed with the instance's
 * signing secret, so the stored value never verifies a guessed credential
 * offline. Null when the runner image has no immutable identity: such a pass
 * is never reused.
 */
export function harnessVerificationDigest(input: {
  adapterType: string; config: Record<string, unknown>; account: unknown; environmentId: string | null;
  runner: Record<string, unknown> | null;
}): string | null {
  if (!input.runner) return null;
  const canonical = JSON.stringify({ v: 2, adapterType: input.adapterType, config: input.config, account: input.account ?? null,
    environmentId: input.environmentId, runner: input.runner }, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : value);
  return `v2:hmac-sha256:${createHmac("sha256", resolveDecisionSigningSecret()).update("harness-verification-v2:").update(canonical).digest("hex")}`;
}

export function assertHarnessTestPassed(result: AdapterEnvironmentTestResult) {
  const verified = result.checks.some(check => check.level === "info" &&
    (/hello_probe_(passed|succeeded)$/.test(check.code) || check.code === "ai_connection_api_key_reverified" || check.code === "copilot_metadata_verified"
      || (result.adapterType === "corpforge_runner" && check.code === "cursor_cloud_account_ready")));
  const authenticationFailed = result.checks.some(check =>
    check.code === ADAPTER_AUTH_MISSING_CHECK_CODE || check.code === "COPILOT_AUTH_REQUIRED" || /_hello_probe_auth_required$/.test(check.code));
  const incomplete = !verified && (result.status === "warn" || result.checks.some(check => check.code.includes("hello_probe")));
  if (result.status === "fail" || authenticationFailed || incomplete) {
    const has = (suffix: string) => result.checks.some(check => check.code.endsWith(suffix));
    const code = result.checks.some(check => check.code === PLUGIN_RUNNER_AI_CONNECTION_REQUIRED) ? PLUGIN_RUNNER_AI_CONNECTION_REQUIRED
      : result.checks.some(check => check.code === RUNNER_REVISION_MISMATCH_CODE) ? RUNNER_REVISION_MISMATCH_CODE
      : result.checks.some(check => check.level === "error" && check.retryable === true) ? "test_environment_unavailable"
      : authenticationFailed ? "harness_auth_failed"
      : has("_hello_probe_model_unavailable") || has("_model_invalid") ? "harness_model_unavailable"
      : has("_command_unresolvable") ? "harness_command_unavailable"
      : has("_cwd_invalid") ? "harness_cwd_invalid"
      : has("_hello_probe_timed_out") ? "harness_probe_timed_out"
      : has("_hello_probe_unexpected_output") ? "harness_probe_unexpected_output"
      : "harness_test_failed";
    throw Object.assign(new Error("The harness test failed"), { code });
  }
}

type HarnessAgent = typeof agents.$inferSelect;
type ManagedHarnessTest = Parameters<ReturnType<typeof agentEnvironmentTestService>["testManagedEnvironment"]>[3];
type HarnessTestInput = Parameters<ReturnType<typeof requireServerAdapter>["testEnvironment"]>[0];

export function agentHarnessTestService(db: Db, manager?: PluginWorkerManager) {
  const tests = agentEnvironmentTestService(db, manager);
  const secrets = secretService(db);
  const environments = environmentService(db);

  async function prepare(agent: HarnessAgent, input: {
    responsibleUserId: string | null; actorId: string; routerTaskKey?: string; environmentId?: string | null;
    scopedEnv?: Array<{ consumerType: "project" | "routine"; consumerId: string; env: Record<string, unknown> }>;
  }) {
    const { responsibleUserId } = input;
    const providerApi = resolveProviderApiPlacement({ agent });
    if (providerApi) assertProviderApiPlacementPolicy(await instanceSettingsService(db).getGeneral());
    const context = { consumerType: "agent" as const, consumerId: agent.id, actorType: "system" as const,
      actorId: input.actorId, responsibleUserId };
    let binding = agent.runtimeConfig.aiConnection ? aiRuntimeConnectionBindingSchema.parse(agent.runtimeConfig.aiConnection) : undefined;
    let config = agent.adapterConfig;
    if (binding?.mode === "router") {
      if (!input.routerTaskKey) throw unprocessable("This agent's AI connection pool selects an account for each task.", { code: "ai_connection_pool_selects_account" });
      const selected = await aiConnectionRouterService(db, manager).resolve({ companyId: agent.companyId,
        poolId: binding.connectionId, agentId: agent.id, userId: responsibleUserId,
        adapterType: agent.adapterType, taskKey: input.routerTaskKey });
      binding = selected.binding;
      config = { ...config, ...selected.runtimeConfig };
    }
    if (binding) config = { ...config, env: stripAiAuthBindings(config.env) };
    const agentConfig = await secrets.resolveAdapterConfigForRuntime(agent.companyId, config, context, { adapterType: agent.adapterType });
    config = agentConfig.config;
    let secretManifest: RuntimeSecretManifestEntry[] = agentConfig.manifest ?? [];
    let runner: Record<string, unknown> | null = providerApi ? { kind: "provider_api" } : { kind: "local", version: serverVersion };
    const environmentId = providerApi ? null : await tests.resolveAdapterTestEnvironmentId(agent.companyId, input.environmentId ?? agent.defaultEnvironmentId, agent.adapterType === "corpforge_runner" && config.provider === "acpx" && config.acpxAgent === "copilot");
    const environment = environmentId ? await environments.getById(environmentId) : null;
    if (environmentId) {
      await tests.assertAdapterTestEnvironmentForCompany(agent.companyId, environmentId, agent.adapterType);
      if (environment && environment.driver !== "local") {
        const image = environment.driver === "sandbox" ? await sandboxBinding(db, environment, agent.companyId).catch(() => null) : null;
        // Only an immutable image digest names the image a test ran in; a snapshot
        // name may be re-pointed without the allocation pinning it, so it never counts.
        const immutable = image && "image" in image;
        runner = immutable ? { kind: "sandbox", environmentId, ...image } : null;
      } else if (environment && (await instanceSettingsService(db).getExperimental()).enableManagedSandboxOnly === true) {
        // The test runs in the managed sandbox instead, whose image is not named here.
        runner = null;
      }
      // Run admission refuses these agents before any lease, so verification must too.
      const preconfiguredHome = agent.adapterType === "corpforge_runner" && config.homeMode === "preconfigured";
      if (agent.adapterType === "corpforge_runner" && environment && (preconfiguredHome || !binding)
        && await pluginEnvironmentRunnerTaskDriver(db, environment)) throw pluginRunnerAiConnectionRequiredFailure(preconfiguredHome);
      const env = Object.fromEntries(Object.entries(binding ? stripAiAuthBindings(environment?.envVars) : parseObject(environment?.envVars))
        .filter(([key]) => !isForbiddenConfigEnvKey(key)));
      const resolved = await secrets.resolveEnvBindings(agent.companyId, env,
        { ...context, consumerType: "environment", consumerId: environmentId });
      config = { ...config, env: { ...resolved.env, ...parseObject(config.env) } };
      secretManifest = [...(resolved.manifest ?? []), ...secretManifest];
    }
    for (const { env, ...consumer } of input.scopedEnv ?? []) {
      const allowed = Object.fromEntries(Object.entries(binding ? stripAiAuthBindings(env) : env).filter(([key]) => !isForbiddenConfigEnvKey(key)));
      const resolved = await secrets.resolveEnvBindings(agent.companyId, allowed, { ...context, ...consumer });
      config = { ...config, env: { ...parseObject(config.env), ...resolved.env } };
      secretManifest = [...secretManifest, ...(resolved.manifest ?? [])];
    }
    return { binding, config, secretManifest, runner, environmentId, environment, providerApi: Boolean(providerApi), responsibleUserId };
  }

  async function run<T>(agent: HarnessAgent, prepared: Awaited<ReturnType<typeof prepare>>, consume: (
    result: AdapterEnvironmentTestResult,
    probe: { input: HarnessTestInput; account: { connectionId: string; grantId: string } | null },
  ) => Promise<T>, hooks: {
    beforeTest?: (account: { connectionId: string; grantId: string } | null) => Promise<void>;
    afterTest?: (result: AdapterEnvironmentTestResult, input: HarnessTestInput) => Promise<AdapterEnvironmentTestResult>;
  } = {}): Promise<T> {
    const { binding, config, environmentId, responsibleUserId } = prepared;
    const target = prepared.providerApi
      ? { executionTarget: null, environmentName: null, fallbackChecks: [], release: async (_status?: "released" | "failed") => {} }
      : await tests.resolveAdapterTestExecutionContext({ agentId: agent.id, companyId: agent.companyId, adapterType: agent.adapterType, environmentId });
    let status: "released" | "failed" = "failed";
    const probed: { account: { connectionId: string; grantId: string } | null } = { account: null };
    try {
      if (target.fallbackChecks.length) throw Object.assign(new Error("The test environment is unavailable"), { code: "test_environment_unavailable" });
      const input: HarnessTestInput = { companyId: agent.companyId, adapterType: agent.adapterType, config,
        executionTarget: target.executionTarget, environmentName: target.environmentName };
      const test = async (testInput: HarnessTestInput, managed?: ManagedHarnessTest) => {
        await hooks.beforeTest?.(probed.account);
        const result = managed ? await tests.testManagedEnvironment(agent.adapterType, testInput, binding!, managed, agent.id)
          : await requireServerAdapter(agent.adapterType).testEnvironment(testInput);
        return hooks.afterTest ? hooks.afterTest(result, testInput) : result;
      };
      const result = binding ? await withManagedAiProbe(db, { ...input, agentId: agent.id, responsibleUserId, binding },
        managed => {
          probed.account = { connectionId: managed.attribution.connectionId, grantId: managed.attribution.grantId };
          return test({ ...input, config: managed.config }, managed);
        })
        : await test(input);
      const outcome = await consume(result, { input, account: probed.account });
      status = "released";
      return outcome;
    } finally { await target.release(status); }
  }

  return { prepare, run };
}

export function agentHarnessVerificationService(db: Db, manager: PluginWorkerManager) {
  const harness = agentHarnessTestService(db, manager);
  async function verify(snapshot: LifecycleAgent): Promise<"complete" | "pending" | "waiting"> {
    const [agent] = await db.select().from(agents).where(and(eq(agents.id, snapshot.id), eq(agents.lifecycleVersion, snapshot.lifecycleVersion)));
    if (!agent) return "pending";
    if (agent.adapterType === "corpforge_runner" && ["openai_dot", "grok_bot"].includes(String(agent.adapterConfig.provider))) {
      const binding = await dotRunnerBroker(db).bindingForAgent(agent.companyId, agent.id);
      return binding?.status === "ready" && binding.wakeVerified && binding.id === agent.adapterConfig[agent.adapterConfig.provider === "grok_bot" ? "externalBindingId" : "dotBindingId"] ? "complete" : "pending";
    }
    if (agent.adapterType === "corpforge_runner" && agent.adapterConfig.provider === "muse") {
      const binding = await museRunnerBroker(db).bindingForAgent(agent.companyId,agent.id);
      return binding?.status === "ready" && binding.paired && binding.receiverDetected && binding.backgroundReplyVerified && binding.id === agent.adapterConfig.museBindingId ? "complete" : "waiting";
    }
    const [company] = await db.select().from(companies).where(eq(companies.id, agent.companyId));
    const responsibleUserId = agent.lifecycleOperation?.responsibleUserId ?? company.defaultResponsibleUserId;
    const prepared = await harness.prepare(agent, { responsibleUserId, actorId: "agent-lifecycle",
      ...(agent.lifecycleOperation ? { routerTaskKey: `lifecycle:${agent.lifecycleOperation.id}` } : {}) });
    const { binding, config, environmentId } = prepared;
    let { runner } = prepared;
    const selectAccount = () => aiConnectionService(db).select({
      companyId: agent.companyId, userId: responsibleUserId, agentId: agent.id,
      adapterType: agent.adapterType, model: config.model, runnerProvider: config.provider,
      acpxAgent: config.acpxAgent, binding: binding!,
    });
    const selected = binding ? await selectAccount() : null;
    // The account and credential generation the binding selected, never the
    // credential: the selected connection and grant, and the current version
    // (and AI session epoch) of every secret its credential reads. Timestamps
    // that change on every use are left out, so a pass stays reusable.
    const connection = selected?.connection;
    const credentialRefs = [...(connection?.credentialSecretRefs ?? []), ...(selected?.grant?.credentialSecretRefs ?? [])];
    const credentialSecretIds = [...new Set(credentialRefs.map(ref => ref.secretId))];
    const readCredentialVersions = async () => credentialSecretIds.length ? await db.select({ id: companySecrets.id,
      latestVersion: companySecrets.latestVersion, aiSessionEpoch: companySecrets.aiSessionEpoch })
      .from(companySecrets).where(and(eq(companySecrets.companyId, agent.companyId), inArray(companySecrets.id, credentialSecretIds)))
      .then(rows => rows.sort((a, b) => a.id.localeCompare(b.id))) : [];
    const accountWith = (credentialVersions: Awaited<ReturnType<typeof readCredentialVersions>>) => selected ? { ...selected.attribution,
      credentialSecretRefs: credentialRefs, externalCredential: connection?.externalCredential ?? null,
      credentialVersions } : null;
    const credentialVersions = await readCredentialVersions();
    // A configuration that already passed in this runner image is verified:
    // a restart or a return to verifying never boots another test sandbox.
    // A local probe without a managed AI connection can use the host's own
    // credentials (environment variables, a CLI login) that no saved
    // configuration names, so such a pass is never reused.
    if (runner?.kind === "local" && !binding) runner = null;
    const digest = harnessVerificationDigest({ adapterType: agent.adapterType, config, account: accountWith(credentialVersions), environmentId, runner });
    if (digest && agent.harnessVerifiedDigest === digest) return "complete";
    return harness.run<"complete">(agent, prepared, async (result, probed) => {
      assertHarnessTestPassed(result);
      // A passing subscription probe can save the credential it refreshed, which
      // advances the version but keeps the AI session epoch; a person's rotation
      // bumps the epoch. Record the generation the probe left, unless any epoch
      // moved: then the pass is not recorded and the next check tests again.
      const verifiedVersions = await readCredentialVersions();
      const sameEpochs = verifiedVersions.length === credentialVersions.length && verifiedVersions.every((row, index) =>
        row.id === credentialVersions[index]!.id && row.aiSessionEpoch === credentialVersions[index]!.aiSessionEpoch);
      // The managed probe selects the account again when it starts. Record the
      // pass only for the account it actually tested.
      const sameAccount = !selected || (probed.account?.connectionId === selected.attribution.connectionId
        && probed.account?.grantId === selected.attribution.grantId);
      const verifiedDigest = digest && sameEpochs && sameAccount
        ? harnessVerificationDigest({ adapterType: agent.adapterType, config, account: accountWith(verifiedVersions), environmentId, runner })
        : null;
      // Record the pass before the lifecycle step completes, so a restart in
      // between reuses it instead of testing again.
      if (verifiedDigest) await db.update(agents).set({ harnessVerifiedDigest: verifiedDigest, harnessVerifiedAt: new Date() })
        .where(and(eq(agents.id, agent.id), eq(agents.lifecycleVersion, snapshot.lifecycleVersion)));
      return "complete";
    });
  }
  return { async verify(snapshot: LifecycleAgent) {
    try { return await verify(snapshot); }
    catch (error) {
      if (readAiConnectionConfigurationFailure(error)) await connectionIntentService(db)
        .requestForQueuedAgentSetup(snapshot.companyId, snapshot.id)
        .catch(() => logger.warn({ agentId: snapshot.id }, "Could not attach queued agent setup connection request"));
      throw error;
    }
  } };
}
