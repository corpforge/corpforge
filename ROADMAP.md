# Roadmap

This document expands the roadmap preview in `README.md`.

The list is directional, not promised. Priorities shift as we learn from running real AI companies on CorpForge, including the one that develops CorpForge itself.

Status tracks the default branch: ✅ available, 🟡 partial or experimental, ⚪ planned. Check [release notes](https://github.com/corpforge/corpforge/releases) for packaged versions. Some capabilities require instance settings, plugins, or provider setup.

Each item links to the GitHub issues that track it. Those issues are the source of truth for scope and decisions; this page only orders them. If you want to work on a roadmap item, comment on its issue before writing code. Bugs, docs, polish, and tightly scoped improvements are the easiest contributions to merge. To extend CorpForge without changing core, use the [plugin system](doc/plugins/PLUGIN_SPEC.md).

## Now

### 🟡 Windows as a first-class platform

The server, embedded database, local adapters, subscription sign-in, desktop app, and test suite run on Windows. Remaining gaps:

- Windows test failures in `adapter-utils`, `server`, and `cli` ([#93](https://github.com/corpforge/corpforge/issues/93))
- Native sync for remote sandboxes when the server runs on Windows ([#81](https://github.com/corpforge/corpforge/issues/81))
- Agent start-up with a real acpx 0.13 install ([#59](https://github.com/corpforge/corpforge/issues/59))
- A desktop child process can open a second app instance ([#58](https://github.com/corpforge/corpforge/issues/58))

### 🟡 Antigravity CLI

Run agents on Google's Antigravity CLI (`agy`), chosen per agent like Claude Code, Kiro, or OpenCode. The CorpForge Runner can already provision the Antigravity ACP server on macOS and Linux, but that runtime is hidden from agent setup. Next: a visible harness for the local `agy` CLI, with Windows support.

### ⚪ Agent branches for parallel work

Today each issue gets its own worktree branch from the project base, unaware of its parent or siblings, and `branchPolicy` / `pullRequestPolicy` have no effect. Agent branches let the person or agent who creates an issue choose its branch: a new feature branch, a sub-branch, the same branch as another issue, or none. Work always integrates through pull requests, so several agents can work in parallel inside one feature and across features.

Epic: [#39](https://github.com/corpforge/corpforge/issues/39). Context and decisions: [#40](https://github.com/corpforge/corpforge/issues/40). Parts: [#41](https://github.com/corpforge/corpforge/issues/41)–[#53](https://github.com/corpforge/corpforge/issues/53).

### ⚪ Agent permissions and autonomy

Giving an agent a permission should be one click, and a refusal should say which layer refused and how to fix it. Directions under design:

- A per-company autonomy level, editable permissions, and one-click permission requests ([#101](https://github.com/corpforge/corpforge/issues/101), still being defined)
- Translate a CorpForge permission profile into each CLI's own command permissions ([#100](https://github.com/corpforge/corpforge/issues/100))
- Limit what local agents can read on the CorpForge computer ([#91](https://github.com/corpforge/corpforge/issues/91))

### ⚪ CorpForge builds CorpForge: first phase

A company of agents inside CorpForge works on this repository. It runs on a stable instance pinned to a release, never on the code it is changing. Agents work in isolated worktrees, one independent issue at a time. Every change goes through a pull request, CI, and review by a different model than its author. People merge. Its first large project is agent branches.

This is how we test CorpForge as a real operator would, and how the items below get prioritized.

## Next

### ⚪ CorpForge builds CorpForge: parallel teams

Once agent branches ship, the maintainers company grows into teams by area (server, UI, runners, connections) that work in parallel. Changes to execution, recovery, budgets, or approvals need a second review and a staging soak before a release adopts them.

### ⚪ Self-Organization

Agents propose structural changes such as role adjustments, delegation changes, and new routines, within governance and approval boundaries. The maintainers company is the first proving ground: an agent turns the company's own friction (failed runs, blocked tasks, agent complaints and suggestions) into issues and proposes changes to its own instructions.

### ⚪ Automatic Organizational Learning

Turn completed work into reusable knowledge: playbooks, recurring fixes, and decision patterns, so future work starts from what the company has already learned.

### ⚪ Automated pull request review

Bring back automatic review for pull requests from people and agents, and choose the plan it runs on ([#86](https://github.com/corpforge/corpforge/issues/86)).

### ⚪ Local Browser on more platforms

The Local Browser connector runs on Windows. Linux, macOS, and remote sandboxes come next.

## Later

### ⚪ Voice-driven computer control

A person talks to an agent that sees the screen and operates the computer in real time, in the spirit of OpenAI's Skydive and its open-source alternatives. In CorpForge it stays governed: the agent's actions follow approvals and connection policies, appear in the activity log, and can be watched, steered, or stopped at any time. It builds on the desktop app and the Local Browser connector. The approach (our own, an open-source project, or a provider) is decided when the work starts.

### ⚪ MAXIMIZER MODE

Higher-autonomy execution: more aggressive delegation, deeper follow-through, and stronger operating loops with clear budgets, visibility, and governance. The point is more output per human supervisor, not hidden autonomy.

### ⚪ Work Queues

Queue-style work streams for repeatable inputs such as support, triage, review, and backlog intake. Existing decision queues group items awaiting input; this item concerns continuous work intake and routing.

### 🟡 Memory / Knowledge

Experimental memory connections support Mem0, Zep, Supermemory, Cognee, and Honcho, and the optional LLM Wiki plugin provides another knowledge workflow. A broader memory and knowledge surface for companies, agents, and projects remains future work. See [memory connections](doc/connections/MEMORY.md).

### 🟡 Cloud deployments

Shipped: multi-tenant isolation with per-company JWT keys, company-scoped cloud tenants, portable company Import/Export, and cloud-managed instance bootstrap. Next: a blob-store relay so large instances can move without a hand-carried bundle.

### ⚪ Bring-your-own-ticket-system

Asana, Linear, and Jira as on-ramps that feed work into CorpForge, while CorpForge owns execution, governance, and outcomes.

### ⚪ Codex

Lowest priority: Codex-specific work waits until everything above it is done. This includes `codex_local` with the ACP engine on Windows, which does not finish tasks ([#57](https://github.com/corpforge/corpforge/issues/57)).

## Available

### 🟡 Desktop App

An Electron app with a tray icon, a single instance, and orderly server shutdown. On Windows it ships as an installer that updates itself from GitHub releases. Other platforms are not packaged yet.

### ✅ Local Browser connector

Agents drive a local Chrome: a fresh browser per run, or a saved profile that a person signs in to once and that several runs can share in parallel. An agent never gets past a sign-in on its own; it hands the browser window to a person instead.

### ✅ Local CLI sign-in and harnesses

Agents set up with local CLI credentials or subscription sign-in for Claude Code, Codex, and other supported CLIs. Built-in adapters cover Claude Code, Codex, Cursor, Gemini CLI, OpenCode, Pi, Hermes, Grok, Kimi Code, Kiro, OpenClaw, and process or HTTP integrations, with models and harnesses chosen per agent.

### ✅ Control plane foundations

- **Plugin system** for optional capabilities such as knowledge bases, tracing, and queues
- **Claw-style agent employees** (OpenClaw and other bring-your-own agents)
- **companies.sh**: import and export entire organizations
- **AGENTS.md configuration** for agents and teams
- **Skills Manager, Skill Studio, and Skills Store**, with version history and restore
- **Scheduled routines**, including webhook-triggered routines
- **Budgets** with spend visibility and hard stops
- **Reviews and approvals** as first-class workflow steps
- **Multiple human users** supervising the same company
- **Cloud and sandbox agents** (E2B, Cloudflare, Daytona, Modal, Novita, Kubernetes)
- **Artifacts and work products**
- **Deep planning**: planning mode, revisioned plans, and plan approvals
- **Enforced outcomes**: watchdogs, recovery actions, and review gates
- **Bounded run recovery** subject to budgets, approvals, and pause gates
- **MCP Tool Gateway and Connected Apps** with per-action Allowed / Ask first / Off policies
- **Secrets Manager** with per-agent access
- **Activity log** and action attribution
- **Agent evals and feedback** in Skill Studio
- **Personal and shared AI accounts** ([AI Connections](doc/connections/AI-CONNECTIONS.md))
- **Shared agents use personal GitHub identities** ([details](doc/execution-github-identity.md))
- **Document comments and revision history**
- **Company-wide search**
- **Agent Chat**, including CEO chat
