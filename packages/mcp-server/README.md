# CorpForge MCP Server

Model Context Protocol server for CorpForge.

This package is a thin MCP wrapper over the existing CorpForge REST API. It does
not talk to the database directly and it does not reimplement business logic.

## Authentication

The server reads its configuration from environment variables:

- `CORPFORGE_API_URL` - CorpForge base URL, for example `http://localhost:3100`
- `CORPFORGE_API_KEY` - bearer token used for `/api` requests
- `CORPFORGE_COMPANY_ID` - optional default company for company-scoped tools
- `CORPFORGE_AGENT_ID` - optional default agent for checkout helpers
- `CORPFORGE_RUN_ID` - optional run id forwarded on mutating requests

Inside an active heartbeat, CorpForge also injects `CORPFORGE_RUNTIME_TOOLS_*` variables. They enable the run-scoped `connections_search` and `connection_request` tools and expire with the run.

## Usage

```sh
npx -y @corpforge/mcp-server
```

Or locally in this repo:

```sh
pnpm --filter @corpforge/mcp-server build
node packages/mcp-server/dist/stdio.js
```

## Tool Surface

Run-scoped connection tools:

- `connections_search`
- `connection_request`

Read tools:

- `corpforgeMe`
- `corpforgeInboxLite`
- `corpforgeListAgents`
- `corpforgeGetAgent`
- `corpforgeListIssues`
- `corpforgeGetIssue`
- `corpforgeGetHeartbeatContext`
- `corpforgeListComments`
- `corpforgeGetComment`
- `corpforgeListIssueApprovals`
- `corpforgeListDocuments`
- `corpforgeGetDocument`
- `corpforgeListDocumentRevisions`
- `corpforgeListProjects`
- `corpforgeGetProject`
- `corpforgeGetIssueWorkspaceRuntime`
- `corpforgeWaitForIssueWorkspaceService`
- `corpforgeListGoals`
- `corpforgeGetGoal`
- `corpforgeListApprovals`
- `corpforgeGetApproval`
- `corpforgeGetApprovalIssues`
- `corpforgeListApprovalComments`

Write tools:

- `corpforgeCreateIssue`
- `corpforgeUpdateIssue`
- `corpforgeCheckoutIssue`
- `corpforgeReleaseIssue`
- `corpforgeAddComment`
- `corpforgeSuggestTasks`
- `corpforgeAskUserQuestions`
- `corpforgeRequestConfirmation`
- `corpforgeUpsertIssueDocument`
- `corpforgeRestoreIssueDocumentRevision`
- `corpforgeControlIssueWorkspaceServices`
- `corpforgeCreateApproval`
- `corpforgeLinkIssueApproval`
- `corpforgeUnlinkIssueApproval`
- `corpforgeApprovalDecision`
- `corpforgeAddApprovalComment`

Escape hatch:

- `corpforgeApiRequest`

`corpforgeApiRequest` is limited to paths under `/api` and JSON bodies. It is
meant for endpoints that do not yet have a dedicated MCP tool.
