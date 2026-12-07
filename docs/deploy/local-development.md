---
title: Local Development
summary: Set up Crewforge for local development
---

Run Crewforge locally with zero external dependencies.

## Prerequisites

- Node.js 24.11+
- pnpm 9+

## Start Dev Server

```sh
pnpm install
pnpm dev
```

This starts:

- **API server** at `http://localhost:3100`
- **UI** served by the API server in dev middleware mode (same origin)

No Docker or external database required. Crewforge uses embedded PostgreSQL automatically.

## One-Command Bootstrap

For a first-time install:

```sh
pnpm crewforge run
```

This does:

1. Auto-onboards if config is missing
2. Runs `crewforge doctor` with repair enabled
3. Starts the server when checks pass

## Bind Presets In Dev

Default `pnpm dev` stays in `local_trusted` with loopback-only binding.

To open Crewforge to a private network with login enabled:

```sh
pnpm dev --bind lan
```

For Tailscale-only binding on a detected tailnet address:

```sh
pnpm dev --bind tailnet
```

Legacy aliases still work and map to the older broad private-network behavior:

```sh
pnpm dev --tailscale-auth
pnpm dev --authenticated-private
```

Allow additional private hostnames:

```sh
npx crewforge allowed-hostname dotta-macbook-pro
```

For full setup and troubleshooting, see [Tailscale Private Access](/deploy/tailscale-private-access).

## Health Checks

```sh
curl http://localhost:3100/api/health
# -> {"status":"ok"}

curl http://localhost:3100/api/companies
# -> []
```

## Safe Worktree Bootstrap for Local Agent Runs

For safer parallel local experiments, initialize a dedicated worktree instance instead of reusing your main checkout:

```sh
npx crewforge worktree:make local-lab --seed-mode minimal
cd ~/crewforge-local-lab
pnpm crewforge worktree env                       # inspect generated env exports
eval "$(npx crewforge worktree env)"             # bash/zsh
pnpm crewforge run
pnpm crewforge doctor
```

If the experiment gets noisy, repair or reseed the worktree without touching the main branch:

```sh
# worktree repair rebuilds the local checkout metadata, so run the checked-out CLI through the direct-exec form.
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts worktree repair --branch crewforge-local-lab
npx crewforge worktree reseed --from . --to crewforge-local-lab
```

When done, shut it down and remove the isolated state explicitly:

```sh
npx crewforge worktree:cleanup local-lab --force
```

## Reset Dev Data

To wipe local data and start fresh:

```sh
rm -rf ~/.crewforge/instances/default/db
pnpm dev
```

## Data Locations

| Data | Path |
|------|------|
| Config | `~/.crewforge/instances/default/config.json` |
| Database | `~/.crewforge/instances/default/db` |
| Storage | `~/.crewforge/instances/default/data/storage` |
| Secrets key | `~/.crewforge/instances/default/secrets/master.key` |
| Logs | `~/.crewforge/instances/default/logs` |

Override with environment variables:

```sh
CREWFORGE_HOME=/custom/path CREWFORGE_INSTANCE_ID=dev pnpm crewforge run
```
