---
title: Antigravity CLI
summary: Antigravity CLI local adapter setup and configuration
---

The `antigravity_local` adapter runs [Antigravity CLI](https://antigravity.google/docs/cli) (`agy`), Google's command-line agent, on the CorpForge host. It supports conversation resume, skill delivery, CorpForge connection tools, and token tracking. It has been tested on Windows.

It runs only in the local environment. SSH and sandbox environments are not supported.

This is not the **Google Antigravity** choice of the CorpForge Runner, which uses its own binary and its own sign-in. This adapter uses the `agy` you installed and the account it is signed in to.

## Prerequisites

- Antigravity CLI 1.5.32 or later. Earlier versions can treat an added directory as the main workspace, so the environment test warns about them and stops.
- `agy` on `PATH`. On Windows the adapter also finds `%LOCALAPPDATA%\agy\bin\agy.exe`, where the official installer puts it.
- A signed-in account: run `agy login` on the host and check it with `agy login --status`.

`GEMINI_API_KEY` alone has no effect on `agy`. API key sign-in is not tested with this adapter.

## Configuration Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `cwd` | string | No | Working directory for the agent process. Created if missing. |
| `model` | string | No | Model id. Defaults to `gemini-4-neon-high`. List them with `agy models`. |
| `instructionsFilePath` | string | No | Markdown instructions file prepended to the prompt. |
| `promptTemplate` | string | No | Prompt used for all runs. |
| `command` | string | No | CLI command override. Defaults to `agy`. |
| `extraArgs` | string[] | No | Additional CLI arguments. The options that change the conversation store are refused: see [Where conversations are stored](#where-conversations-are-stored). |
| `env` | object | No | Environment variables (supports secret refs). |
| `timeoutSec` | number | No | Process timeout (0 = no timeout). |
| `graceSec` | number | No | Grace period before force-kill. |

There is no separate effort setting: the model id includes it, for example `gemini-4-neon-low` or `gemini-4-neon-high`.

## Execution

Each run executes:

```sh
agy --app_data_dir=corpforge-antigravity [--settings <your settings.json>] \
  --no-server --dangerously-skip-permissions --output-format stream-json --model <model> \
  [--conversation <id>] [--add-dir <run directory>]
```

The prompt is sent on stdin. `--no-server` keeps the run in its own process, with its own environment, instead of a shared `agy` server.

If the saved conversation no longer exists, the adapter starts a new one.

### Where conversations are stored

Runs and the environment test keep their conversations and logs in `~/.gemini/corpforge-antigravity`. Your own `agy` uses `~/.gemini/antigravity-cli`. The shared `agy` server resumes every interrupted conversation that it finds in its store. With a separate store, the server that your `agy` starts never resumes a CorpForge run. Only CorpForge continues it, in the next run.

- **Your settings still apply.** If `~/.gemini/antigravity-cli/settings.json` exists, the adapter passes its path with `--settings`, so your permission rules stay in force. CorpForge does not copy the file. If the file is not valid JSON, the run fails and shows the error from `agy`. A `--settings` value in `extraArgs` replaces it.
- **You do not sign in again.** The runs use the account of your `agy`. `agy` keeps the session in the system keyring, or in a file in its store when there is no keyring. For the second case, the adapter links the session file from your store. It does not copy the file. If the system does not permit the link, the run continues when `agy` still has a session. If `agy` has no session, the run fails with `antigravity_session_link_failed`. To correct this, let the user that runs CorpForge create symbolic links. On Windows, turn on Developer Mode.
- **A run never opens a sign-in window.** The adapter first runs `agy login --status`. The run starts only if that command succeeds:
  - If there is no session, the run fails with `antigravity_auth_required`. Run `agy login` to correct this.
  - If there is no network, the run fails with `antigravity_network_unavailable`, and CorpForge tries again automatically.
  - If the command fails for a different reason, or does not answer in 30 seconds, the run fails with `antigravity_sign_in_check_failed` and shows the error from `agy`.
- **`~/.gemini/config` is shared.** The runs use the same MCP servers as your `agy`.
- **To see a CorpForge conversation**, run `agy --app_data_dir=corpforge-antigravity --no-server`. Do not start a server on that store: it resumes the interrupted runs.
- **`--app_data_dir` is not in `agy --help`.** If your version does not accept it, the run and the environment test fail with `antigravity_store_unsupported`. CorpForge does not use the shared store instead.
- **`extraArgs` cannot change the store.** The run and the environment test fail with `antigravity_extra_args_unsupported` if `extraArgs` contains `--app_data_dir`, `--gemini_dir`, `--server`, or `--no-server=false`. Remove the option from the agent's extra arguments.

**After you update from an earlier CorpForge version**, the old conversations stay in `~/.gemini/antigravity-cli`. Each agent starts a new conversation in its next run. Your `agy` can still resume a run that was interrupted before the update. To prevent this, delete those conversations with `agy conversations clean <id>` before you open `agy`.

Runs set `AGY_CLI_DISABLE_AUTO_UPDATE=true`, so `agy` does not replace its own binary while agents use it. Update it with `agy update` or your package manager. To let runs update it, set the variable to another value in `env`.

## Skills and Connection Tools

CorpForge creates a temporary directory for each run and passes it with `--add-dir`. It holds the selected skills in `.agents/skills` and the CorpForge connections in `.agents/mcp_config.json`. The directory is deleted when the run ends, also when it fails. CorpForge adds no skills or connections to the workspace or to `~/.gemini`.

`agy` does not expand environment variables in MCP headers, so the configuration file holds the run's connection tokens. On macOS and Linux only the user that runs CorpForge can read it; on Windows it has the permissions of that user's temporary directory. The tokens do not appear in the command arguments, the prompt, or the run metadata.

`agy` accepts only letters, digits, `_` and `-` in a tool name, and at most 59 characters for the server name and the tool name together. It drops other tools without a message. The adapter therefore asks the CorpForge gateway for short names, such as `read-note-1a2b3c4d5e6f`. The end of the name identifies the connection and the tool, and it does not change between runs. Permissions, approvals, and activity use the complete name.

If the workspace defines an MCP server with the same name as a CorpForge connection, the run uses the CorpForge connection.

## Cost and Budgets

`agy` reports tokens, not money. CorpForge records the tokens of each run and leaves the cost unpriced.

**A money budget does not stop these agents.** Their usage counts as included in the signed-in account's plan, so it adds nothing to the spend that a budget measures. Check the account's quota with `agy usage`.

## Trust

An unattended run cannot answer prompts, so it passes `--dangerously-skip-permissions`: `agy` runs any tool without confirmation. Only point an `antigravity_local` agent at workspaces you trust.
