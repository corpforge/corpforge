---
title: Quickstart
summary: Get CorpForge running in minutes
---

Get CorpForge running locally in under 5 minutes.

## Quick Start

Prerequisites: Node.js 24.11+ and pnpm 9.15+.

```sh
git clone https://github.com/corpforge/corpforge.git
cd corpforge
pnpm install
pnpm corpforge onboard --yes
```

This walks you through setup, configures your environment, and gets CorpForge running.

If you already have a CorpForge install, rerunning `onboard` keeps your current config and data paths intact. Use `node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts configure` if you want to edit settings.

To start CorpForge again later:

```sh
pnpm corpforge run
```

This auto-onboards if config is missing, runs health checks with auto-repair, and starts the server.

> **Note:** The CLI is not published on npm yet. The `corpforge` package on npm only reserves the name until the first release, so run the CLI from a cloned copy of the repository with `pnpm corpforge`, not with `npx corpforge`.

## Local Development

For contributors working on CorpForge itself, from the cloned repository:

```sh
pnpm install
pnpm dev
```

This starts the API server and UI at [http://localhost:3100](http://localhost:3100).

No external database required — CorpForge uses an embedded PostgreSQL instance by default.

## What's Next

Once CorpForge is running:

1. Create your first company in the web UI
2. Define a company goal
3. Create a CEO agent and configure its adapter
4. Build out the org chart with more agents
5. Set budgets and assign initial tasks
6. Hit go — agents start their heartbeats and the company runs

<Card title="Core Concepts" href="/start/core-concepts">
  Learn the key concepts behind CorpForge
</Card>
