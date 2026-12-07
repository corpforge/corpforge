import { AGENT_OBSERVABILITY_ENV_KEYS } from "./drivers/agent-observability.js";
/** Names minted by the controller from the resolved task configuration.
 * Values remain in the process environment, never in argv or this manifest.
 * Do not mint this projection from ambient process.env.
 */
export const CONFIGURED_ENVIRONMENT_KEYS = "CREWFORGE_CONFIGURED_ENV_KEYS";

export const GENERATED_RUNTIME_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  CONFIGURED_ENVIRONMENT_KEYS,
  ...AGENT_OBSERVABILITY_ENV_KEYS,
  "CREWFORGE_AGENT_ID", "CREWFORGE_AGENT_KEY_ID", "CREWFORGE_AGENT_PUBLIC_KEY", "CREWFORGE_AGENT_PRIVATE_KEY",
  "CREWFORGE_API_KEY", "CREWFORGE_API_URL", "CREWFORGE_API_BRIDGE_MODE", "CREWFORGE_COMPANY_ID", "CREWFORGE_INSTANCE_ID",
  "CREWFORGE_RUNTIME_NOTIFICATION_HELPER", "CREWFORGE_RUNTIME_NOTIFICATION_CONTEXT", "CREWFORGE_RUN_ID", "CREWFORGE_NORMALIZED_SESSION_ID", "CREWFORGE_RUNNER_INSTANCE_ID", "CREWFORGE_RUNNER_BOOTSTRAP_TICKET", "CREWFORGE_TASK_ID", "CREWFORGE_APPROVAL_ID", "CREWFORGE_APPROVAL_STATUS", "CREWFORGE_LINKED_ISSUE_IDS",
  "CREWFORGE_WAKE_REASON", "CREWFORGE_WAKE_COMMENT_ID", "CREWFORGE_WAKE_PAYLOAD_JSON", "CREWFORGE_EXECUTION_MODE",
  "CREWFORGE_WORKSPACES_JSON", "CREWFORGE_WORKSPACE_ID", "CREWFORGE_WORKSPACE_CWD", "CREWFORGE_WORKSPACE_SOURCE",
  "CREWFORGE_WORKSPACE_REPO_URL", "CREWFORGE_WORKSPACE_REPO_REF", "CREWFORGE_WORKSPACE_BRANCH",
  "CREWFORGE_WORKSPACE_WORKTREE_PATH", "CREWFORGE_WORKSPACE_REALIZATION_MODE", "CREWFORGE_WORKSPACE_AUTHORITATIVE_ROOT",
  "CREWFORGE_RUNTIME_PRIMARY_URL", "CREWFORGE_RUNTIME_SERVICES_JSON", "CREWFORGE_RUNTIME_SERVICE_INTENTS_JSON",
  "CREWFORGE_AGENT_MESSAGE_KEY", "CREWFORGE_HARNESS_CHECKOUT_KEY", "CREWFORGE_EXTERNAL_CHAT_EXECUTION_BOUND_KEY",
  "CREWFORGE_NATIVE_MCP_STDIO", "CREWFORGE_NATIVE_MCP_PROXY",
  "CREWFORGE_NATIVE_MCP_NAME", "CREWFORGE_NATIVE_MCP_URL", "CREWFORGE_NATIVE_MCP_TOKEN", "CREWFORGE_AI_PROVIDER_KEY",
  "CREWFORGE_PROVIDER_TRACE_PATH", "CREWFORGE_PROVIDER_TRACE_MAX_BYTES", "CREWFORGE_ACPX_CREDENTIAL_BINDING",
  "CREWFORGE_RUNNER_NETWORK_ACCESS", "CREWFORGE_RUNNER_NETWORK_ROOTS", "CREWFORGE_RUNNER_EXTERNAL_SANDBOX",
  "CREWFORGE_GITHUB_AUTH_MODE", "CREWFORGE_GITHUB_HOST_HOME", "CREWFORGE_GIT_METADATA_ROOTS",
  "CREWFORGE_GITHUB_BROKER_TOKEN", "CREWFORGE_GITHUB_BROKER_URL", "CREWFORGE_GITHUB_BRIDGE_TOKEN", "CREWFORGE_GITHUB_LAUNCHER_DIR",
]);

export const PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS: readonly string[] = [
  "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK", "OPENROUTER_API_KEY", "XAI_API_KEY", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN",
  "COPILOT_GITHUB_TOKEN", "KIMI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "CREWFORGE_GIT_TOKEN",
];

const RESERVED_KEYS = new Set([
  "PATH", "HOME", "USERPROFILE", "CODEX_HOME", "AGENT_HOME", "SHELL", "NODE_OPTIONS", "NODE_PATH",
  "PYTHONPATH", "PYTHONHOME", "RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB", "BASH_ENV", "ENV", "ZDOTDIR", "GH_CONFIG_DIR",
  ...PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS,
]);

function eligibleKey(key: string): boolean {
  const upper = key.toUpperCase();
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)
    && !GENERATED_RUNTIME_ENVIRONMENT_KEYS.has(upper)
    && !RESERVED_KEYS.has(upper)
    && !/^(?:LD_|DYLD_|GIT_CONFIG_|CREWFORGE_(?:RUNNER_|NATIVE_|GITHUB_|ACPX_|CURSOR_CLOUD_|VERIFIED_))/.test(upper);
}

function checkedNames(names: unknown): string[] {
  if (!Array.isArray(names) || names.length > 128 || names.some(name => typeof name !== "string" || !eligibleKey(name))
    || new Set(names).size !== names.length) throw new Error("Invalid configured environment projection");
  return (names as string[]).sort();
}

/** Mint at the server's resolved configuration boundary, before host inheritance. */
export function configuredEnvironmentProjection(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = checkedNames(Object.keys(source).filter(key => source[key] !== undefined && eligibleKey(key)));
  return configuredEnvironment({ ...source, [CONFIGURED_ENVIRONMENT_KEYS]: JSON.stringify(names) });
}

/** Accept only an explicitly supplied, controller-minted projection. */
export function configuredEnvironment(source: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const raw = source?.[CONFIGURED_ENVIRONMENT_KEYS];
  if (raw === undefined) return {};
  if (Buffer.byteLength(raw) > 20_000) throw new Error("Invalid configured environment projection");
  let names: string[];
  try { names = checkedNames(JSON.parse(raw)); } catch { throw new Error("Invalid configured environment projection"); }
  const result: NodeJS.ProcessEnv = {};
  let bytes = 0;
  for (const name of names) {
    const value = source?.[name];
    if (typeof value !== "string" || value.includes("\0")) throw new Error("Invalid configured environment value");
    const size = Buffer.byteLength(name) + Buffer.byteLength(value);
    bytes += size;
    if (size > 65_536 || bytes > 262_144) throw new Error("Configured environment exceeds its bounded launch size");
    result[name] = value;
  }
  result[CONFIGURED_ENVIRONMENT_KEYS] = JSON.stringify(names);
  return result;
}

export function configuredEnvironmentKeys(source: NodeJS.ProcessEnv | undefined): string[] {
  return Object.keys(configuredEnvironment(source)).filter(key => key !== CONFIGURED_ENVIRONMENT_KEYS).sort();
}
