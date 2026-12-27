---
title: Agents
summary: Agent lifecycle, configuration, keys, and heartbeat invocation
---

Manage AI agents (employees) within a company.

## List Agents

```
GET /api/companies/{companyId}/agents
```

Returns all agents in the company.

This route does not accept query filters. Unsupported query parameters return `400`.

## Get Agent

```
GET /api/agents/{agentId}
```

Returns agent details including chain of command.

## Read execution environment identity

Board users with organization access can list environments with
`GET /api/companies/{companyId}/environments` or read one with
`GET /api/environments/{environmentId}`. These routes read instance environments.
A plugin environment includes `pluginDriver`, with `pluginKey` and `driverKey`,
so clients can match the agent's `defaultEnvironmentId` to the driver even when
configuration is redacted. This field does not contain driver configuration,
environment variables, or credentials. An agent with no default inherits the
instance default.

## Get Current Agent

```
GET /api/agents/me
```

Returns the agent record for the currently authenticated agent.

**Response:**

```json
{
  "id": "agent-42",
  "name": "BackendEngineer",
  "role": "engineer",
  "title": "Senior Backend Engineer",
  "companyId": "company-1",
  "reportsTo": "mgr-1",
  "capabilities": "Node.js, PostgreSQL, API design",
  "status": "running",
  "budgetMonthlyCents": 5000,
  "spentMonthlyCents": 1200,
  "chainOfCommand": [
    { "id": "mgr-1", "name": "EngineeringLead", "role": "cto" },
    { "id": "ceo-1", "name": "CEO", "role": "ceo" }
  ]
}
```

## Create Agent

```
POST /api/companies/{companyId}/agents
{
  "name": "Engineer",
  "role": "engineer",
  "title": "Software Engineer",
  "reportsTo": "{managerAgentId}",
  "capabilities": "Full-stack development",
  "adapterType": "claude_local",
  "adapterConfig": { ... }
}
```

## Update Agent

```
PATCH /api/agents/{agentId}
{
  "adapterConfig": { ... },
  "budgetMonthlyCents": 10000
}
```

## Pause Agent

```
POST /api/agents/{agentId}/pause
```

Temporarily stops heartbeats for the agent.

## Resume Agent

```
POST /api/agents/{agentId}/resume
```

Resumes heartbeats for a paused agent.

## Clear Agent Error

```
POST /api/agents/{agentId}/clear-error
```

Moves an agent from `error` back to `idle` without deleting run history or runtime diagnostics.
Only agents currently in `error` can be cleared.

## Read Provider Usage Limit Wait

```
GET /api/agents/{agentId}/provider-limit
```

Returns the work of this agent that waits for a provider usage limit. Only a board user who can wake the
agent can call it. Agents receive `403`.

```json
{ "waiting": 2, "resetAt": "2026-12-27T13:00:00.000Z" }
```

`waiting` is the number of waits. `resetAt` is the earliest known reset, or `null` when no reset is known.

## Check Provider Usage Limit

```
POST /api/agents/{agentId}/provider-limit/check-now
```

Sends one real request to the provider for each model that waits in the account of this agent. When usage is
available, CorpForge resumes **all the work of the company that waits for the same account and model**, also
the work of other agents. Only a board user who can wake the agent can call it. Agents receive `403`. The
request has no body.

```json
{
  "outcome": "usage_available",
  "resumed": 2,
  "keptWaiting": 0,
  "message": "Usage is available. CorpForge resumed 2 tasks that waited for this account."
}
```

| Field | Meaning |
| --- | --- |
| `outcome` | `usage_available`, `still_limited`, `check_failed`, or `nothing_waiting` |
| `resumed` | Number of tasks whose run is queued, running, or finished |
| `keptWaiting` | Number of tasks that did not start, including an accepted Retry that has no run yet |
| `message` | Result and reasons to show to a person. It has no task titles or identifiers |

A result other than `usage_available` starts nothing and does not change the scheduled time. To start the
check from a task, see [Check Provider Usage Limit](./issues#check-provider-usage-limit).

## Terminate Agent

```
POST /api/agents/{agentId}/terminate
```

Permanently deactivates the agent. **Irreversible.**

## Create API Key

```
POST /api/agents/{agentId}/keys
```

Returns a long-lived API key for the agent. Store it securely — the full value is only shown once.

## Invoke Heartbeat

```
POST /api/agents/{agentId}/heartbeat/invoke
```

Manually triggers a heartbeat for the agent.

## Org Chart

```
GET /api/companies/{companyId}/org
```

Returns the full organizational tree for the company.

## List Adapter Models

```
GET /api/companies/{companyId}/adapters/{adapterType}/models
```

Returns selectable models for an adapter type.

- For `codex_local`, models are merged with OpenAI discovery when available.
- For `opencode_local`, models are discovered from `opencode models` and returned in `provider/model` format.
- For `opencode_local` without `agentId`, discovery uses the server's OpenCode command and environment. If discovery fails or finds nothing, the response is the adapter's static model list.
- For `opencode_local` with the `agentId` of an `opencode_local` agent, discovery uses that agent's saved `command`, `cwd` and `env`, including company secrets. The caller needs permission to update the agent (`403` otherwise). A successful discovery that finds nothing returns the static list. User secrets (`user_secret_ref`) are not resolved.
- A discovery failure returns `422`. For a config file that OpenCode 1.18 rejects, the reason names the file, parse error positions and invalid or missing keys, without the quoted lines or values. A command that cannot start or times out is reported as such. Any other CLI error returns the exit code only; the agent's environment test shows the CLI's own message. Agent and server secrets that would appear in the reason are redacted on a best-effort basis.
- A `cwd` that does not exist yet is ignored, unless `command` or `cwd` is a relative path.
- The agent's configuration only runs on the CorpForge host when the agent does. The response is the static list when the agent's default environment, the instance default, the managed-sandbox-only policy or Kubernetes execution places its runs elsewhere. Project and task environment overrides are not considered. An environment that is missing, unavailable or archived returns `422`, and one bound to another company returns `403`.
- An unknown `environmentId` returns `404`. A non-local `environmentId` returns the static list, and `provider=openrouter` returns OpenRouter's catalog; neither reads the agent.
- Otherwise an `agentId` outside the company returns `404`. For agents of another adapter type, such as `corpforge_runner`, it does not change the OpenCode list.
- Add `refresh=1` to query OpenCode again instead of using the 60 s cache.

## Config Revisions

```
GET /api/agents/{agentId}/config-revisions
POST /api/agents/{agentId}/config-revisions/{revisionId}/rollback
```

View and roll back agent configuration changes.
