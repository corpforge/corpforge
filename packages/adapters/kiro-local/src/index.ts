export const type = "kiro_local";
export const label = "Kiro CLI (local)";

export const SANDBOX_INSTALL_COMMAND = "curl -fsSL https://cli.kiro.dev/install | bash";

export const DEFAULT_KIRO_LOCAL_MODEL = "auto";

/**
 * Fallback catalog (kiro-cli 3.8.2). The server asks the installed CLI for the
 * live list with `kiro-cli chat --list-models -f json` when it can.
 */
export const models = [
  { id: DEFAULT_KIRO_LOCAL_MODEL, label: "Auto" },
  { id: "claude-opus-5.5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5.5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5.5", label: "Claude Haiku 5.5" },
  { id: "gpt-5.6-sol", label: "GPT 5.6 Sol" },
  { id: "gpt-5.6-terra", label: "GPT 5.6 Terra" },
  { id: "gpt-5.6-luna", label: "GPT 5.6 Luna" },
  { id: "glm-5", label: "GLM-5" },
  { id: "qwen3-coder-next", label: "Qwen3 Coder Next" },
];

export const KIRO_SUPPORTED_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type KiroEffort = (typeof KIRO_SUPPORTED_EFFORTS)[number];

/** `auto` picks the model per task, so Kiro exposes no effort control for it. */
export function resolveKiroEffort(effort: string, model: string): KiroEffort | null {
  const normalized = effort.trim().toLowerCase();
  const normalizedModel = model.trim();
  if (!normalizedModel || normalizedModel === DEFAULT_KIRO_LOCAL_MODEL) return null;
  return (KIRO_SUPPORTED_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as KiroEffort)
    : null;
}

/**
 * Kiro meters runs in credits, not tokens. CorpForge budgets are in money, so
 * each credit is priced at Kiro's published add-on credit rate unless the agent
 * overrides it with `usdPerCredit`.
 * https://kiro.dev/docs/billing/add-on-credits/
 */
export const DEFAULT_KIRO_USD_PER_CREDIT = 0.04;

export const agentConfigurationDoc = `# kiro_local agent configuration

Adapter: kiro_local

Use when:
- You want CorpForge to run Kiro CLI (kiro-cli) locally on the host machine
- You want Kiro sessions resumed across heartbeats

Don't use when:
- You need webhook-style external invocation (use http or openclaw_gateway)
- The agent must run in an SSH or sandbox environment (kiro_local is local only)
- Kiro CLI is not installed and logged in on the machine that runs CorpForge

Core fields:
- cwd (string, optional): default absolute working directory fallback for the agent process (created if missing when possible)
- instructionsFilePath (string, optional): absolute path to a markdown instructions file prepended to the run prompt
- promptTemplate (string, optional): run prompt template
- model (string, optional): Kiro model id. Defaults to "auto".
- effort (string, optional): low | medium | high | xhigh | max. Ignored when model is "auto".
- usdPerCredit (number, optional): price of one Kiro credit, used for cost tracking and budgets. Defaults to 0.04.
- command (string, optional): defaults to "kiro-cli". On Windows, falls back to %LOCALAPPDATA%\\Kiro-Cli\\kiro-cli.exe when it is not on PATH.
- extraArgs (string[], optional): additional CLI args
- env (object, optional): KEY=VALUE environment variables

Operational fields:
- timeoutSec (number, optional): run timeout in seconds
- graceSec (number, optional): SIGTERM grace period in seconds

Notes:
- Runs use \`kiro-cli chat --no-interactive --output-format stream-json\`, with the prompt sent on stdin. Kiro reports the credits each run used, so budget limits apply.
- Runs pass \`--trust-all-tools\` and \`--trust-workspace\`: an unattended run never waits for a prompt, and hooks, agents and MCP servers defined in the workspace's \`.kiro/\` folder load without asking.
- CorpForge skills are copied into a temporary per-run directory and named in the prompt. Nothing is written to the workspace.
- CorpForge connection tools reach Kiro through an agent file in \`~/.kiro/agents\` (or KIRO_HOME) that exists only during the run and holds no tokens. If extraArgs sets \`--agent\`, that agent is used instead and connection tools are not available.
- Authentication uses \`kiro-cli login\`, or KIRO_API_KEY for headless hosts.
`;
