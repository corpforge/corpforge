import type { AdapterProviderModel } from "@corpforge/adapter-utils";

export const DEFAULT_CLAUDE_LOCAL_MODEL = "claude-opus-5-5";

/** Resolve CorpForge's default without replacing an explicit provider model. */
export function resolveClaudeModel(
  model: unknown,
  env: Record<string, unknown> = {},
): string {
  const configured = typeof model === "string" ? model.trim() : "";
  if (configured) return configured;
  const environmentModel = typeof env.ANTHROPIC_MODEL === "string" ? env.ANTHROPIC_MODEL.trim() : "";
  if (environmentModel) return environmentModel;
  // These providers use their own model IDs and region-specific defaults.
  const providerFlag = (value: unknown) => value === "1" || value === "true";
  if (
    providerFlag(env.CLAUDE_CODE_USE_BEDROCK)
    || providerFlag(env.CLAUDE_CODE_USE_VERTEX)
    || (typeof env.ANTHROPIC_BEDROCK_BASE_URL === "string" && env.ANTHROPIC_BEDROCK_BASE_URL.trim())
  ) {
    return "";
  }
  return DEFAULT_CLAUDE_LOCAL_MODEL;
}

export const providerModel: AdapterProviderModel = {
  envKeys: ["ANTHROPIC_MODEL"],
  resolve: ({ config, env, inheritedEnv }) => {
    const effective = { ...inheritedEnv, ...env };
    const configured = typeof config.model === "string" && config.model.trim();
    const deciding = effective.ANTHROPIC_MODEL?.trim() ? ["ANTHROPIC_MODEL"]
      : ["ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "ANTHROPIC_BEDROCK_BASE_URL"];
    if (!configured && deciding.some(key => effective[key] === null)) return null;
    return resolveClaudeModel(config.model, effective);
  },
};

export const type = "claude_local";

export function claudeLocalReasoningEffortsForModel(model: string): readonly string[] {
  const id = model.trim().replace(/\[1m\]$/, "").replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, "");
  if (/^claude-haiku-/.test(id)) return [];
  if (/^claude-(?:opus-5(?:-5)?|opus-4-[78]|sonnet-5(?:-5)?|fable-5(?:-1)?)$/.test(id)) {
    return ["low", "medium", "high", "xhigh", "max"];
  }
  if (/^claude-(?:opus|sonnet)-4-6(?:-v1)?$/.test(id)) return ["low", "medium", "high", "max"];
  return ["low", "medium", "high"];
}
export const label = "Claude Code";

export const SANDBOX_INSTALL_COMMAND = "npm install -g @anthropic-ai/claude-code";

// Ordered the way the Claude app orders models (#14877): the newest release of each family
// first, by decreasing capability, then older releases grouped by family. The server applies the
// same order to discovered models (server/model-order.ts); the picker keeps it.
export const models = [
  { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
  { id: "claude-mythos-5", label: "Claude Mythos 5" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
  { id: "claude-fable-5", label: "Claude Fable 5" },
  { id: "claude-opus-5", label: "Claude Opus 5" },
  { id: "claude-opus-4-8", label: "Claude Opus 4.8" },
  { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
  { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
  { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
  { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
];

export const agentConfigurationDoc = `# claude_local agent configuration

Adapter: claude_local

Core fields:
- engine (string, optional): defaults to ACP, including legacy unset/"auto" values. Missing prerequisites and execution failures fail the run without changing engines. Set "cli" to explicitly select the CLI engine.
- cwd (string, optional): default absolute working directory fallback for the agent process (created if missing when possible)
- instructionsFilePath (string, optional): absolute path to a markdown instructions file injected at runtime
- model (string, optional): Claude model id. Missing or blank defaults to ${DEFAULT_CLAUDE_LOCAL_MODEL} in both CLI and ACP, including existing agents. Explicit model IDs and ANTHROPIC_MODEL overrides are preserved. Bedrock/Vertex without an explicit model retain their provider default.
- effort (string, optional): model-specific reasoning effort passed via --effort (low|medium|high; current Opus, Sonnet 5/5.5, and Fable models also support xhigh|max)
- chrome (boolean, optional): pass --chrome when running Claude
- promptTemplate (string, optional): run prompt template
- maxTurnsPerRun (number, optional): max turns for one run
- dangerouslySkipPermissions (boolean, optional, default true): allow non-interactive Claude runs to proceed without approval prompts. Local and remote targets receive --dangerously-skip-permissions for all built-in and connected tools. Managed sandbox targets also identify themselves to Claude so root container launches support bypass. Non-sandbox root processes must run Claude as a non-root user; CorpForge does not silently downgrade the requested mode.
- isolatePersonalConfig (boolean, optional, default false; CLI engine only, not the ACP engine): do not load the operator's personal Claude setup. Runs pass --setting-sources project,local (no user plugins, skills, hooks or settings) and a strict, empty MCP config unless CorpForge supplies its own, so agents cannot reach personal MCP servers such as browser control or mail. Credentials are unaffected.
- command (string, optional): defaults to "claude"
- extraArgs (string[], optional): additional CLI args
- env (object, optional): KEY=VALUE environment variables
- workspaceStrategy (object, optional): execution workspace strategy; currently supports { type: "git_worktree", baseRef?, branchTemplate?, worktreeParentDir? }
- workspaceRuntime (object, optional): reserved for workspace runtime metadata; workspace runtime services are manually controlled from the workspace UI and are not auto-started by heartbeats
- filesystemScope (string, optional): set to "workspace" to confine local CLI filesystem access with Bubblewrap. Off by default. The workspace and Claude config remain writable; other host paths are hidden.
- filesystemExtraPaths (array, optional): additional absolute host paths exposed inside the workspace sandbox. String entries are read-only; object entries use { path: "/absolute/path", access: "ro" | "rw" }.
- filesystemSandboxCommand (string, optional): Bubblewrap executable name or absolute path; defaults to "bwrap". Linux only.
- networkScope (string, optional): "deny" blocks all network egress; "allowlist" permits only networkAllowlist targets through CorpForge's HTTP(S) proxy. Off by default.
- networkAllowlist (string[], optional): exact hostnames, hostname:port entries, or origin URLs. Include the configured Claude provider origin, such as "api.anthropic.com", Bedrock/Vertex endpoints, or a custom gateway.

ACP fields (only when engine="acp"):
- agentCommand (string, optional): override for the Claude ACP server command; defaults to the package-local claude-agent-acp binary
- mode (string, optional, default "persistent"): ACP session mode ("persistent" or "oneshot")
- stateDir (string, optional): ACP session state directory; defaults to Corpforge-managed company/agent scoped storage
- nonInteractivePermissions (string, optional, default "deny"): fallback when the ACP agent asks for input outside an interactive session
- warmHandleIdleMs (number, optional, default 0): keep the ACP process warm for this many ms after a successful run
- stalledToolTimeoutSec (number, optional, default 1800): end the turn as failed ("acpx_tool_stalled") when a pending tool call gets no ACP update for this many seconds; 0 disables it. The default stays at least 15 minutes above MCP_TOOL_TIMEOUT, a BASH_MAX_TIMEOUT_MS that you set in env, and the timeout that a foreground command declares. A call queued behind an earlier command is not stalled while that command keeps sending updates
- background commands (ACP engine only): when a turn ends with a background command still running, the run stays open until the command ends and the agent receives its result. The command's own timeout sets the limit (30 minutes without one). CorpForge launches Claude with BASH_MAX_TIMEOUT_MS=2147483647 (about 24 days) unless env sets another value. A command that is cut is recorded in resultJson.unmanagedBackgroundTask with its cause and the end of its output

Operational fields:
- timeoutSec (number, optional): run timeout in seconds
- graceSec (number, optional): SIGTERM grace period in seconds

Notes:
- Claude Opus 5.5 uses model ID \`claude-opus-5-5\` and requires Claude Code v2.1.280 or later.
- Claude Sonnet 5.5 uses model ID \`claude-sonnet-5-5\` and requires Claude Code v2.1.284 or later.
- filesystemScope and networkScope are spawn-level confinement and are orthogonal to Claude permission flags. Both require Bubblewrap on the host and explicit engine="cli"; default or explicit ACP is rejected because ACP confinement is not yet supported. networkScope="allowlist" injects HTTP_PROXY/HTTPS_PROXY for the CLI while its private network namespace blocks direct sockets, so every required provider/API hostname must be listed explicitly.
- The Claude ACP lane requires Node >=24.11.0 and @agentclientprotocol/claude-agent-acp to be installed with this adapter package. Missing prerequisites fail both default and explicit ACP runs with an actionable setup error; the adapter never switches engines automatically.
- For ACP runs, model selection is passed through ANTHROPIC_MODEL at ACP server startup; Corpforge-managed Claude permissions and ephemeral skill materialization are handled by the shared ACP engine.
- Local ACP runs use the installed Claude Code: CLAUDE_CODE_EXECUTABLE (agent env or server env), else "command" (default "claude") on PATH. Without one they use the executable built into the Claude Agent SDK.
- Without ANTHROPIC_API_KEY, the model picker shows the models that the installed Claude Code reports, cached for one day (Refresh queries again; run "claude update" to get new models). If it reports none, the picker uses the public models.dev catalog (CORPFORGE_CLAUDE_MODELS_CATALOG_URL overrides its URL), then the built-in list, and retries after five minutes. CORPFORGE_ADAPTER_MODELS still replaces the whole list.
- When CorpForge realizes a workspace/runtime for a run, it injects CORPFORGE_WORKSPACE_* and CORPFORGE_RUNTIME_* env vars for agent-side tooling.
`;
