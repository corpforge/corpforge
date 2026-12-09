---
title: Setup Commands
summary: Onboard, run, doctor, and configure
---

Instance setup and diagnostics commands.

## `corpforge run`

One-command bootstrap and start:

```sh
pnpm corpforge run
```

Does:

1. Auto-onboards if config is missing
2. Runs `corpforge doctor` with repair enabled
3. Starts the server when checks pass

Choose a specific instance:

```sh
npx corpforge run --instance dev
```

## `corpforge onboard`

Interactive first-time setup:

```sh
pnpm corpforge onboard
```

If CorpForge is already configured, rerunning `onboard` keeps the existing config in place. Use `corpforge configure` to change settings on an existing install.

First prompt:

1. `Quickstart` (recommended): local defaults (embedded database, no LLM provider, local disk storage, default secrets)
2. `Advanced setup`: full interactive configuration

Start immediately after onboarding:

```sh
pnpm corpforge onboard --run
```

Quickstart defaults + immediate start:

```sh
pnpm corpforge onboard --yes
```

When onboarding starts CorpForge from an interactive terminal, it opens the
onboarding page in your browser once. Non-interactive terminals stay silent.
Suppress browser opening explicitly for headless or automated runs with either
environment variable:

```sh
CORPFORGE_NO_BROWSER=1 pnpm corpforge onboard --yes
CORPFORGE_OPEN_ON_LISTEN=false pnpm corpforge onboard --yes
```

On an existing install, `--yes` now preserves the current config and just starts CorpForge with that setup.

## `corpforge doctor`

Health checks with optional auto-repair:

```sh
pnpm corpforge doctor
pnpm corpforge doctor --repair
```

Validates:

- Server configuration
- Database connectivity
- Secrets adapter configuration, including AWS Secrets Manager non-secret env
  config when selected
- Storage configuration
- Missing key files

## `corpforge configure`

Update configuration sections:

```sh
pnpm corpforge configure --section server
pnpm corpforge configure --section secrets
pnpm corpforge configure --section storage
```

`--section secrets` updates the deployment-level provider used as the fallback
for secrets that do not target a specific company vault. Per-company provider
vaults (named instances, default vault selection, multiple vaults per provider,
coming-soon GCP/Vault) live in the board UI under
`Company Settings → Secrets → Provider vaults` and the
`/api/companies/{companyId}/secret-provider-configs` API.

## `corpforge env`

Show resolved environment configuration:

```sh
pnpm corpforge env
```

This now includes bind-oriented deployment settings such as `CORPFORGE_BIND` and `CORPFORGE_BIND_HOST` when configured.

## `corpforge allowed-hostname`

Allow a private hostname for authenticated/private mode:

```sh
npx corpforge allowed-hostname my-tailscale-host
```

## Local Storage Paths

| Data | Default Path |
|------|-------------|
| Config | `~/.corpforge/instances/default/config.json` |
| Database | `~/.corpforge/instances/default/db` |
| Logs | `~/.corpforge/instances/default/logs` |
| Storage | `~/.corpforge/instances/default/data/storage` |
| Secrets key | `~/.corpforge/instances/default/secrets/master.key` |

Override with:

```sh
CORPFORGE_HOME=/custom/home CORPFORGE_INSTANCE_ID=dev pnpm corpforge run
```

Or pass `--data-dir` directly on any command:

```sh
npx corpforge run --data-dir ./tmp/corpforge-dev
npx corpforge doctor --data-dir ./tmp/corpforge-dev
```
