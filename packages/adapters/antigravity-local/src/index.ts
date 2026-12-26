export const type = "antigravity_local";
export const label = "Antigravity CLI (local)";

export const DEFAULT_ANTIGRAVITY_LOCAL_MODEL = "gemini-4-neon-high";

export const models = [
  { id: DEFAULT_ANTIGRAVITY_LOCAL_MODEL, label: "Gemini Neon (High)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)" },
  { id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" },
  { id: "gemini-4-neon-low", label: "Gemini Neon (Low)" },
  { id: "gemini-4-carbon-medium", label: "Gemini Carbon (Medium)" },
  { id: "gemini-4-carbon-high", label: "Gemini Carbon (High)" },
  { id: "gemini-4-carbon-low", label: "Gemini Carbon (Low)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini Hydrogen (Low)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
];

export const agentConfigurationDoc = `# antigravity_local agent configuration

Adapter: antigravity_local

Use when:
- You want CorpForge to run Google's Antigravity CLI (agy) locally on the host machine
- You want Antigravity conversations resumed across heartbeats

Don't use when:
- You need webhook-style external invocation (use http or openclaw_gateway)
- The agent must run in an SSH or sandbox environment (antigravity_local is local only)
- Antigravity CLI is not installed and signed in on the machine that runs CorpForge
- A money budget must stop the agent: agy reports tokens but no cost

Core fields:
- cwd (string, optional): default absolute working directory fallback for the agent process (created if missing when possible)
- instructionsFilePath (string, optional): absolute path to a markdown instructions file prepended to the run prompt
- promptTemplate (string, optional): run prompt template
- model (string, optional): model id from \`agy models\`. Defaults to "${DEFAULT_ANTIGRAVITY_LOCAL_MODEL}". The id includes the reasoning effort.
- command (string, optional): defaults to "agy". On Windows, falls back to %LOCALAPPDATA%\\agy\\bin\\agy.exe when it is not on PATH.
- extraArgs (string[], optional): additional CLI args. --app_data_dir, --gemini_dir, --server and --no-server=false are refused, because they change the conversation store.
- env (object, optional): KEY=VALUE environment variables

Operational fields:
- timeoutSec (number, optional): run timeout in seconds
- graceSec (number, optional): SIGTERM grace period in seconds

Notes:
- Runs and the environment test keep their conversations in \`~/.gemini/corpforge-antigravity\`, not in the store of the user's own agy. This prevents another agy from resuming an interrupted run. The user's settings.json still applies.
- Runs use \`agy --no-server --dangerously-skip-permissions --output-format stream-json\`, with the prompt sent on stdin. An unattended run never waits for a prompt.
- CorpForge skills and connection tools reach agy through a temporary per-run directory passed with \`--add-dir\`. It is removed when the run ends. CorpForge adds no skills or connections to the workspace or to \`~/.gemini\`.
- A CorpForge connection replaces a workspace MCP server that has the same name during the run.
- Runs set AGY_CLI_DISABLE_AUTO_UPDATE=true, so agy does not replace its own binary while agents use it. Set the variable in env to override it.
- Tokens are recorded, but the cost is unpriced, so a money budget does not stop these agents.
- Authentication uses \`agy login\`. GEMINI_API_KEY alone has no effect.
`;
