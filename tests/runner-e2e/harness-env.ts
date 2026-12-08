import { PUBLIC_ORIGIN_CONTROL_ENV, PUBLIC_ORIGIN_RECEIPT_ENV } from "./chat-public-origin.js";
import { scrubChatPrivateEnvironment } from "./chat-private-inputs.js";
import { CHAT_ANNOUNCEMENT_FEED_URL, CHAT_ANNOUNCEMENT_SCENARIO } from "./chat-announcement-fixture.js";
import { PRIVATE_DIAGNOSTICS_ENV } from "./private-diagnostics.js";
import { installedDaytonaPluginKeys } from "./installed-daytona-plugin.js";
import { QUALIFIED_ACPX_PROFILES } from "../../packages/corpforge-runner/src/drivers/acpx/qualified-profiles.js";
import { assertInstalledCliSelection, installedCliKeys, usesInstalledCli } from "./installed-cli.js";
import path from "node:path";
import { isEvalRemoteOrigin } from "./eval-remote-gateway.js";
import { chatNeedsApiTools, isManagedHiringCase } from "./chat-cases.js";
import { CREDENTIAL_NAMES } from "./types.js";
import type { MatrixExecution } from "./types.js";

const DATABASE_KEYS = ["DATABASE_URL", "DATABASE_MIGRATION_URL", "CORPFORGE_RUNNER_E2E_POSTGRES_ADMIN_URL"] as const;
const AMBIENT_CORPFORGE_CREDENTIAL_KEYS = [
  "CORPFORGE_API_KEY",
  "CORPFORGE_ACPX_CANDIDATE_ADMISSION",
  "CORPFORGE_AGENT_API_KEY",
  "CORPFORGE_TASK_BRIDGE_TOKEN",
  "CORPFORGE_E2E_GATEWAY_TOKEN",
  "CORPFORGE_E2E_GATEWAY_PHASE_PATH",
  "CORPFORGE_E2E_OTLP_RELAY_URL",
  "CORPFORGE_E2E_REMOTE_GATEWAY_ORIGIN",
  "CORPFORGE_SETUP_TOKEN",
  "CORPFORGE_SECRETS_MASTER_KEY",
  "CORPFORGE_SECRETS_MASTER_KEY_FILE",
] as const;
const GENERATED_SERVER_SECRET_KEYS = [
  "CORPFORGE_AGENT_JWT_SECRET",
  "CORPFORGE_DECISION_SIGNING_SECRET",
  "CORPFORGE_TOOL_ACTION_SIGNING_SECRET",
  "BETTER_AUTH_SECRET",
] as const;
const AMBIENT_EXTERNAL_STATE_KEYS = [
  "CORPFORGE_STORAGE_S3_BUCKET",
  "CORPFORGE_STORAGE_S3_REGION",
  "CORPFORGE_STORAGE_S3_ENDPOINT",
  "CORPFORGE_STORAGE_S3_PREFIX",
  "CORPFORGE_STORAGE_S3_FORCE_PATH_STYLE",
] as const;
const PROVIDER_SECRET_KEY = /^(?:OPENAI|ANTHROPIC|OPENROUTER|BRAINTRUST|DAYTONA|XAI|GROK|KIMI|CURSOR|COPILOT|GITHUB|GH)(?:_|$)/;

/** Vault SDK authority is never ambient chat input. An explicitly selected
 * server-only vault handoff supplies its own finite overrides after scrubbing. */
export function scrubAmbientVaultEnvironment(env: NodeJS.ProcessEnv) {
  for (const name of Object.keys(env)) if (name.startsWith("AWS_") || name.startsWith("CORPFORGE_SECRETS_AWS_")) delete env[name];
  return env;
}

export function applyEvalGatewayEnvironment(env: NodeJS.ProcessEnv, credential: string, gateway: {
  token: string; baseUrl: string; phasePath: string; observability?: { token: string; baseUrl: string };
}) {
  for (const name of Object.keys(env)) {
    if (CREDENTIAL_NAMES.includes(name as typeof CREDENTIAL_NAMES[number])
      || PROVIDER_SECRET_KEY.test(name) && /KEY|TOKEN|SECRET|PASSWORD/.test(name)) delete env[name];
  }
  delete env.CORPFORGE_E2E_OTLP_RELAY_URL;
  delete env.CORPFORGE_E2E_REMOTE_GATEWAY_ORIGIN;
  if (isEvalRemoteOrigin(gateway.baseUrl)) env.CORPFORGE_E2E_REMOTE_GATEWAY_ORIGIN = gateway.baseUrl;
  env[credential] = gateway.token;
  env.CORPFORGE_E2E_GATEWAY_BASE_URL = gateway.baseUrl;
  env.CORPFORGE_E2E_GATEWAY_TOKEN = gateway.token;
  env.CORPFORGE_E2E_GATEWAY_PHASE_PATH = gateway.phasePath;
  if (gateway.observability) {
    env.BRAINTRUST_API_KEY = gateway.observability.token;
    env.CORPFORGE_E2E_OTLP_RELAY_URL = gateway.observability.baseUrl;
  }
}

export function runnerE2EServerControlPaths(temporaryRoot: string) {
  const controlDirectory = path.join(temporaryRoot, "control");
  return {
    controlDirectory,
    restartRequestPath: path.join(
      controlDirectory,
      "server-restart.request.json",
    ),
    restartAcknowledgementPath: path.join(
      controlDirectory,
      "server-restart.ack.json",
    ),
  };
}

/**
 * Native cells use the debug binary produced once by build:runner-binaries.
 * Preserve an explicit override for release builds and developer workflows.
 */
export function resolveCorpforgeRunnerBinaryForHarness(
  executions: readonly MatrixExecution[],
  repositoryRoot: string,
  configuredPath = process.env.CORPFORGE_RUNNER_BINARY,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (configuredPath?.trim()) return configuredPath;
  if (
    !executions.some((execution) => execution.profile.generation === "native")
  ) {
    return undefined;
  }

  return path.join(
    repositoryRoot,
    "packages",
    "corpforge-runner",
    "runner",
    "target",
    "debug",
    platform === "win32" ? "corpforge-runnerd.exe" : "corpforge-runnerd",
  );
}

/**
 * Remote native cells stage the same controller-owned binary whose digest is
 * authorized by the PRP control plane. Local cells launch it directly.
 */
export function resolveCorpforgeRemoteRunnerBinaryForHarness(
  executions: readonly MatrixExecution[],
  runnerBinary: string | undefined,
  configuredPath = process.env.CORPFORGE_RUNNER_REMOTE_BINARY_PATH,
  platform: NodeJS.Platform = process.platform,
  architecture: NodeJS.Architecture = process.arch,
): string | undefined {
  if (configuredPath?.trim()) return configuredPath;
  if (!runnerBinary) return undefined;
  // The pinned Daytona runtime is Linux/x64. Other controller binaries cannot
  // run there; discover its verified runnerd unless an explicit cross-build is set.
  if (platform !== "linux" || architecture !== "x64") return undefined;
  return executions.some(
    (execution) =>
      execution.profile.generation === "native" &&
      execution.environment.expectedExecutionTarget.kind === "remote",
  )
    ? runnerBinary
    : undefined;
}

/**
 * Keep fixture-only provider switches scoped to the one isolated harness that
 * needs them. In particular, the pinned legacy OpenCode model is routed by the
 * paid gateway and may not appear in OpenCode's public model catalog.
 */
export function buildRunnerE2EProcessEnvironment(
  source: NodeJS.ProcessEnv,
  executions: readonly MatrixExecution[],
): NodeJS.ProcessEnv {
  const installed = usesInstalledCli(source);
  if (installed) assertInstalledCliSelection(source, executions);
  const result = { ...source };
  if (executions.some(execution => execution.suite.id === "chat-features")) scrubAmbientVaultEnvironment(result);
  delete result[PUBLIC_ORIGIN_CONTROL_ENV]; delete result[PUBLIC_ORIGIN_RECEIPT_ENV];
  if (executions.some(execution => execution.suite.id === "chat-features")) scrubChatPrivateEnvironment(result, executions);
  else scrubChatPrivateEnvironment(result, []);
  delete result.CORPFORGE_RUNNER_E2E_POSTGRES_ADMIN_URL;
  // The supervisor's read-only recovery observer must use the same disposable
  // instance key as the serving child, never a launching shell's vault key.
  delete result.CORPFORGE_SECRETS_MASTER_KEY;
  delete result.CORPFORGE_SECRETS_MASTER_KEY_FILE;
  delete result.CORPFORGE_E2E_GATEWAY_PHASE_PATH;
  delete result.CORPFORGE_E2E_OTLP_RELAY_URL;
  delete result.CORPFORGE_E2E_REMOTE_GATEWAY_ORIGIN;
  // Only the isolated dismissal journey consumes the reviewed public staging feed.
  // Other cells keep announcements disabled so ambient notices cannot obscure evidence.
  const announcement = executions.length === 1 && executions[0]!.suite.id === "chat-features"
    && executions[0]!.task.id === CHAT_ANNOUNCEMENT_SCENARIO;
  result.CORPFORGE_ANNOUNCEMENTS_ENABLED = announcement ? "true" : "false";
  if (announcement) result.CORPFORGE_ANNOUNCEMENTS_FEED_URL = CHAT_ANNOUNCEMENT_FEED_URL;
  delete result.OPENCODE_ALLOW_ALL_MODELS;
  // Discard ambient admission. Only explicit candidate cells authorize the
  // exact model in their isolated server; credentials still use company secrets.
  delete result.CORPFORGE_RUNNER_ACPX_QUALIFICATION;
  delete result.CORPFORGE_ACPX_CANDIDATE_ADMISSION;
  const candidates = new Map<string, string>();
  for (const execution of executions) {
    const agent = execution.profile.qualificationCandidate;
    if (!agent) continue;
    const admittedSuite = agent === "kimi"
      ? execution.suite.id === "kimi-qualification" && execution.profile.id === "runner-acpx-kimi"
      : execution.suite.id === "extended-harnesses"
      || execution.suite.id === "rich-acp-warm-continuity"
      || (execution.suite.id === "pi-native" && agent === "pi")
      || (execution.suite.id === "pi-controls" && agent === "pi")
      || (["cursor-native", "native-provider-loss"].includes(execution.suite.id) && agent === "cursor")
      || (["copilot-protection", "copilot-provider-death"].includes(execution.suite.id) && agent === "copilot")
      || (execution.suite.id === "native-active-stop" && (agent === "cursor" || agent === "copilot"));
    if (!admittedSuite || !execution.suite.manualOnly) {
      throw new Error("Candidate qualification requires an explicit provider qualification suite");
    }
    if (QUALIFIED_ACPX_PROFILES[agent].qualificationStatus !== "pending") {
      continue;
    }
    if (agent === "kimi") continue;
    const prior = candidates.get(agent);
    if (prior !== undefined && prior !== execution.profile.model) throw new Error("Conflicting candidate models");
    candidates.set(agent, execution.profile.model);
  }
  // Installed lanes must prove normal production admission without candidate overrides.
  if (candidates.size > 0 && !installed) {
    result.CORPFORGE_RUNNER_ACPX_QUALIFICATION = JSON.stringify(
      [...candidates].map(([agent, model]) => ({ agent, model })),
    );
  }
  // These stories explicitly require the native API surface. Other suites
  // retain the server default or any supplied operator restriction.
  if (executions.some((e) => isManagedHiringCase(e.suite.id, e.task.id) || chatNeedsApiTools(e.suite.id, e.task.id))) {
    result.CORPFORGE_RUNNER_API_TOOLS_ENABLED = "true";
  }
  if (
    executions.length > 0 &&
    executions.every(
      (execution) =>
        execution.profile.generation === "legacy" &&
        execution.profile.provider === "opencode",
    )
  ) {
    result.OPENCODE_ALLOW_ALL_MODELS = "true";
  }
  return result;
}

/**
 * Build the environment inherited by the CorpForge server. Paid credentials
 * deliberately stay in the launcher/Playwright process and cross the server
 * boundary through encrypted company secrets. Explicit subscription fixtures
 * stage their login in the disposable company's private credential home.
 */
export function buildCorpforgeServerEnvironment(
  source: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const result = scrubChatPrivateEnvironment({ ...source }, [], true);
  scrubAmbientVaultEnvironment(result);
  delete result[PUBLIC_ORIGIN_CONTROL_ENV]; delete result[PUBLIC_ORIGIN_RECEIPT_ENV];
  delete result[PRIVATE_DIAGNOSTICS_ENV];
  delete result.CORPFORGE_RUNNER_E2E_POSTGRES_ADMIN_URL;
  for (const key of Object.keys(result)) {
    if (PROVIDER_SECRET_KEY.test(key)) delete result[key];
  }
  for (const key of [
    ...CREDENTIAL_NAMES,
    ...DATABASE_KEYS,
    ...AMBIENT_CORPFORGE_CREDENTIAL_KEYS,
    ...AMBIENT_EXTERNAL_STATE_KEYS,
  ]) {
    delete result[key];
  }
  for (const key of [...GENERATED_SERVER_SECRET_KEYS, ...installedCliKeys, ...installedDaytonaPluginKeys, "CORPFORGE_RUNNER_E2E_UPGRADE_ARTIFACTS"]) delete result[key];
  Object.assign(result, overrides);
  delete result[PRIVATE_DIAGNOSTICS_ENV];
  return result;
}

export function assertIsolatedServerEnvironment(
  env: NodeJS.ProcessEnv,
  expected: {
    temporaryRoot: string;
    corpforgeHome: string;
    configPath: string;
    workspaceStorage?: NodeJS.ProcessEnv;
  },
) {
  const home = env.CORPFORGE_HOME;
  const config = env.CORPFORGE_CONFIG;
  if (home !== expected.corpforgeHome || config !== expected.configPath) {
    throw new Error(
      "CorpForge server environment does not use the allocated home/config paths",
    );
  }
  if (
    !home.startsWith(`${expected.temporaryRoot}/`) ||
    !config.startsWith(`${expected.temporaryRoot}/`)
  ) {
    throw new Error(
      "CorpForge server paths escape the isolated temporary root",
    );
  }
  if (env.XDG_CACHE_HOME !== path.join(expected.temporaryRoot, "xdg-cache")) {
    throw new Error(
      "CorpForge server cache does not use the allocated temporary root",
    );
  }
  for (const key of [
    ...CREDENTIAL_NAMES,
    ...DATABASE_KEYS,
    ...AMBIENT_CORPFORGE_CREDENTIAL_KEYS,
    ...AMBIENT_EXTERNAL_STATE_KEYS,
  ]) {
    if (env[key] && !(AMBIENT_EXTERNAL_STATE_KEYS.includes(key as typeof AMBIENT_EXTERNAL_STATE_KEYS[number])
      && expected.workspaceStorage?.[key] === env[key] && expected.workspaceStorage?.CORPFORGE_STORAGE_PROVIDER === "s3"))
      throw new Error(
        `CorpForge server environment unexpectedly contains ${key}`,
      );
  }
  if (expected.workspaceStorage && Object.entries(expected.workspaceStorage).some(([key, value]) => env[key] !== value)) {
    throw new Error("CorpForge server storage does not match its explicit synthetic workspace qualification");
  }
  for (const key of GENERATED_SERVER_SECRET_KEYS) {
    if (!env[key])
      throw new Error(`CorpForge server environment is missing ${key}`);
  }
}
