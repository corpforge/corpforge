# Crewforge MCP Server

Model Context Protocol server for Crewforge.

This package is a thin MCP wrapper over the existing Crewforge REST API. It does
not talk to the database directly and it does not reimplement business logic.

## Authentication

The server reads its configuration from environment variables:

- `CREWFORGE_API_URL` - Crewforge base URL, for example `http://localhost:3100`
- `CREWFORGE_API_KEY` - bearer token used for `/api` requests
- `CREWFORGE_COMPANY_ID` - optional default company for company-scoped tools
- `CREWFORGE_AGENT_ID` - optional default agent for checkout helpers
- `CREWFORGE_RUN_ID` - optional run id forwarded on mutating requests

Inside an active heartbeat, Crewforge also injects `CREWFORGE_RUNTIME_TOOLS_*` variables. They enable the run-scoped `connections_search` and `connection_request` tools and expire with the run.

## Usage

```sh
npx -y @crewforge/mcp-server
```

Or locally in this repo:

```sh
pnpm --filter @crewforge/mcp-server build
node packages/mcp-server/dist/stdio.js
```

## Tool Surface

Run-scoped connection tools:

- `connections_search`
- `connection_request`

Read tools:

- `crewforgeMe`
- `crewforgeInboxLite`
- `crewforgeListAgents`
- `crewforgeGetAgent`
- `crewforgeListIssues`
- `crewforgeGetIssue`
- `crewforgeGetHeartbeatContext`
- `crewforgeListComments`
- `crewforgeGetComment`
- `crewforgeListIssueApprovals`
- `crewforgeListDocuments`
- `crewforgeGetDocument`
- `crewforgeListDocumentRevisions`
- `crewforgeListProjects`
- `crewforgeGetProject`
- `crewforgeGetIssueWorkspaceRuntime`
- `crewforgeWaitForIssueWorkspaceService`
- `crewforgeListGoals`
- `crewforgeGetGoal`
- `crewforgeListApprovals`
- `crewforgeGetApproval`
- `crewforgeGetApprovalIssues`
- `crewforgeListApprovalComments`

Write tools:

- `crewforgeCreateIssue`
- `crewforgeUpdateIssue`
- `crewforgeCheckoutIssue`
- `crewforgeReleaseIssue`
- `crewforgeAddComment`
- `crewforgeSuggestTasks`
- `crewforgeAskUserQuestions`
- `crewforgeRequestConfirmation`
- `crewforgeUpsertIssueDocument`
- `crewforgeRestoreIssueDocumentRevision`
- `crewforgeControlIssueWorkspaceServices`
- `crewforgeCreateApproval`
- `crewforgeLinkIssueApproval`
- `crewforgeUnlinkIssueApproval`
- `crewforgeApprovalDecision`
- `crewforgeAddApprovalComment`

Escape hatch:

- `crewforgeApiRequest`

`crewforgeApiRequest` is limited to paths under `/api` and JSON bodies. It is
meant for endpoints that do not yet have a dedicated MCP tool.
