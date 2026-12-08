import { AGENT_OBSERVABILITY_ENV_KEYS } from "./drivers/agent-observability.js";
/** Names minted by the controller from the resolved task configuration.
 * Values remain in the process environment, never in argv or this manifest.
 * Do not mint this projection from ambient process.env.
 */
export const CONFIGURED_ENVIRONMENT_KEYS = "CORPFORGE_CONFIGURED_ENV_KEYS";

export const GENERATED_RUNTIME_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  CONFIGURED_ENVIRONMENT_KEYS,
  ...AGENT_OBSERVABILITY_ENV_KEYS,
  "CORPFORGE_AGENT_ID", "CORPFORGE_AGENT_KEY_ID", "CORPFORGE_AGENT_PUBLIC_KEY", "CORPFORGE_AGENT_PRIVATE_KEY",
  "CORPFORGE_API_KEY", "CORPFORGE_API_URL", "CORPFORGE_API_BRIDGE_MODE", "CORPFORGE_COMPANY_ID", "CORPFORGE_INSTANCE_ID",
  "CORPFORGE_RUNTIME_NOTIFICATION_HELPER", "CORPFORGE_RUNTIME_NOTIFICATION_CONTEXT", "CORPFORGE_RUN_ID", "CORPFORGE_NORMALIZED_SESSION_ID", "CORPFORGE_RUNNER_INSTANCE_ID", "CORPFORGE_RUNNER_BOOTSTRAP_TICKET", "CORPFORGE_TASK_ID", "CORPFORGE_APPROVAL_ID", "CORPFORGE_APPROVAL_STATUS", "CORPFORGE_LINKED_ISSUE_IDS",
  "CORPFORGE_WAKE_REASON", "CORPFORGE_WAKE_COMMENT_ID", "CORPFORGE_WAKE_PAYLOAD_JSON", "CORPFORGE_EXECUTION_MODE",
  "CORPFORGE_WORKSPACES_JSON", "CORPFORGE_WORKSPACE_ID", "CORPFORGE_WORKSPACE_CWD", "CORPFORGE_WORKSPACE_SOURCE",
  "CORPFORGE_WORKSPACE_REPO_URL", "CORPFORGE_WORKSPACE_REPO_REF", "CORPFORGE_WORKSPACE_BRANCH",
  "CORPFORGE_WORKSPACE_WORKTREE_PATH", "CORPFORGE_WORKSPACE_REALIZATION_MODE", "CORPFORGE_WORKSPACE_AUTHORITATIVE_ROOT",
  "CORPFORGE_RUNTIME_PRIMARY_URL", "CORPFORGE_RUNTIME_SERVICES_JSON", "CORPFORGE_RUNTIME_SERVICE_INTENTS_JSON",
  "CORPFORGE_AGENT_MESSAGE_KEY", "CORPFORGE_HARNESS_CHECKOUT_KEY", "CORPFORGE_EXTERNAL_CHAT_EXECUTION_BOUND_KEY",
  "CORPFORGE_NATIVE_MCP_STDIO", "CORPFORGE_NATIVE_MCP_PROXY",
  "CORPFORGE_NATIVE_MCP_NAME", "CORPFORGE_NATIVE_MCP_URL", "CORPFORGE_NATIVE_MCP_TOKEN", "CORPFORGE_AI_PROVIDER_KEY",
  "CORPFORGE_PROVIDER_TRACE_PATH", "CORPFORGE_PROVIDER_TRACE_MAX_BYTES", "CORPFORGE_ACPX_CREDENTIAL_BINDING",
  "CORPFORGE_RUNNER_NETWORK_ACCESS", "CORPFORGE_RUNNER_NETWORK_ROOTS", "CORPFORGE_RUNNER_EXTERNAL_SANDBOX",
  "CORPFORGE_GITHUB_AUTH_MODE", "CORPFORGE_GITHUB_HOST_HOME", "CORPFORGE_GIT_METADATA_ROOTS",
  "CORPFORGE_GITHUB_BROKER_TOKEN", "CORPFORGE_GITHUB_BROKER_URL", "CORPFORGE_GITHUB_BRIDGE_TOKEN", "CORPFORGE_GITHUB_LAUNCHER_DIR",
]);

export const PROVIDER_CREDENTIAL_ENVIRONMENT_KEYS: readonly string[] = [
  "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK", "OPENROUTER_API_KEY", "XAI_API_KEY", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN",
  "COPILOT_GITHUB_TOKEN", "KIMI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "CORPFORGE_GIT_TOKEN",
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
    && !/^(?:LD_|DYLD_|GIT_CONFIG_|CORPFORGE_(?:RUNNER_|NATIVE_|GITHUB_|ACPX_|CURSOR_CLOUD_|VERIFIED_))/.test(upper);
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
