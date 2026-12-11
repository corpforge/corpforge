---
title: Kiro CLI
summary: Kiro CLI local adapter setup and configuration
---

The `kiro_local` adapter runs [Kiro CLI](https://kiro.dev/cli) (`kiro-cli`) on the CorpForge host. It supports session resume, skill delivery, effort control, and cost tracking from Kiro credits.

It runs only in the local environment. SSH and sandbox environments are not supported.

## Prerequisites

- Kiro CLI 3.x installed. On Windows the adapter also finds `%LOCALAPPDATA%\Kiro-Cli\kiro-cli.exe` when it is not on `PATH`.
- Authentication, one of:
  - `kiro-cli login` on the host (check it with `kiro-cli whoami`)
  - `KIRO_API_KEY` in the adapter env or the server environment. A stored login takes precedence.

## Configuration Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `cwd` | string | No | Working directory for the agent process. Created if missing. |
| `model` | string | No | Kiro model id. Defaults to `auto`. List them with `kiro-cli chat --list-models`. |
| `effort` | string | No | `low`, `medium`, `high`, `xhigh`, or `max`. Ignored when the model is `auto`. |
| `usdPerCredit` | number | No | Price of one Kiro credit. Defaults to `0.04`. |
| `instructionsFilePath` | string | No | Markdown instructions file prepended to the prompt. |
| `promptTemplate` | string | No | Prompt used for all runs. |
| `command` | string | No | CLI command override. Defaults to `kiro-cli`. |
| `extraArgs` | string[] | No | Additional CLI arguments. |
| `env` | object | No | Environment variables (supports secret refs). |
| `timeoutSec` | number | No | Process timeout (0 = no timeout). |
| `graceSec` | number | No | Grace period before force-kill. |

## Execution

Each run executes:

```sh
kiro-cli chat --agent-engine v3 --no-interactive --trust-all-tools --trust-workspace \
  --output-format stream-json --model <model> [--effort <effort>] [--resume-id <session>]
```

The prompt is sent on stdin.

The adapter does not offer Kiro's ACP mode (`kiro-cli acp`). Kiro does not report credits to an ACP client, so budget limits could not apply.

## Cost and Budgets

Kiro bills in credits, with a different multiplier per model. The adapter reads the credits each run used and records `credits × usdPerCredit` as an estimated cost, so budget limits and the automatic pause apply.

The default of $0.04 is Kiro's [add-on credit price](https://kiro.dev/docs/billing/add-on-credits/). Credits included in your plan cost less than that or nothing extra. Set `usdPerCredit` to match what you want a budget to measure.

A run that ends without a usage report, for example after a timeout, is recorded as unpriced.

## Trust

An unattended run cannot answer prompts, so it passes `--trust-all-tools` and `--trust-workspace`. Kiro runs any tool without confirmation, and loads the hooks, agents, and MCP servers in the workspace's `.kiro/` folder. Only point a `kiro_local` agent at workspaces you trust.

## Skills

CorpForge copies the selected skills into a directory it owns and names that directory in the prompt. It does not write to the workspace or to `~/.kiro`.
