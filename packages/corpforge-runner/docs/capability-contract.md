<!-- GENERATED FILE — DO NOT EDIT. Run pnpm generate:capability-inventory. -->

# Capability Capability Contract

This generated contract is a self-contained derivative of the CorpForge skill, its seven references, the CorpForge Evals corpus, and the legacy MCP tool surface. It does not import or contact the CorpForge control plane.

The skill/reference inventory and eval cases are the only normative behavior sources. CorpForge does not use the legacy MCP calls as a production capability surface; all MCP names below are traceability aliases folded into normative eval rows. Their disposition, grants, assertions, and evidence contract are inherited from the target row rather than classified independently.

## Baseline Counts

- Skill/reference headings: 166
- Eval cases: 106 across 16 groups
- Total normative rows: 272
- Legacy MCP aliases folded into normative rows: 42

| Eval group | Cases |
| --- | ---: |
| hb | 5 |
| co | 6 |
| st | 8 |
| cm | 6 |
| se | 4 |
| su | 4 |
| bl | 5 |
| dp | 3 |
| ix | 9 |
| ap | 6 |
| ar | 4 |
| er | 9 |
| rf | 22 |
| mh | 4 |
| rs | 3 |
| wk | 8 |

## Regeneration

- `pnpm --dir packages/corpforge-runner generate:capability-inventory` imports the canonical baselines and rewrites every generated file.
- `pnpm --dir packages/corpforge-runner check:capability-inventory` validates counts, uniqueness, normative dispositions, one-to-one MCP folds, required fields, and generated-file drift without requiring the external eval repository.

## Skill / Reference Rows

| Capability | Primary disposition | Source anchor |
| --- | --- | --- |
| skill:skills/corpforge/SKILL.md:corpforge-skill:10 | optional_agent_tool | skills/corpforge/SKILL.md:10 |
| skill:skills/corpforge/SKILL.md:terminology:14 | optional_agent_tool | skills/corpforge/SKILL.md:14 |
| skill:skills/corpforge/SKILL.md:authentication:20 | control_plane_owned | skills/corpforge/SKILL.md:20 |
| skill:skills/corpforge/SKILL.md:conversation-tasks:44 | optional_agent_tool | skills/corpforge/SKILL.md:44 |
| skill:skills/corpforge/SKILL.md:server-verified-external-chat-turns:66 | control_plane_owned | skills/corpforge/SKILL.md:66 |
| skill:skills/corpforge/SKILL.md:the-heartbeat-procedure:106 | optional_agent_tool | skills/corpforge/SKILL.md:106 |
| skill:skills/corpforge/SKILL.md:generated-artifacts-and-work-products:218 | always_agent_tool | skills/corpforge/SKILL.md:218 |
| skill:skills/corpforge/SKILL.md:status-quick-guide:266 | control_plane_owned | skills/corpforge/SKILL.md:266 |
| skill:skills/corpforge/SKILL.md:monitors-and-watchers-say-only-what-you-actually-scheduled:276 | optional_agent_tool | skills/corpforge/SKILL.md:276 |
| skill:skills/corpforge/SKILL.md:delegating-review-tasks:297 | always_agent_tool | skills/corpforge/SKILL.md:297 |
| skill:skills/corpforge/SKILL.md:managing-a-user-s-inbox:308 | control_plane_owned | skills/corpforge/SKILL.md:308 |
| skill:skills/corpforge/SKILL.md:issue-dependencies-blockers:316 | control_plane_owned | skills/corpforge/SKILL.md:316 |
| skill:skills/corpforge/SKILL.md:requesting-board-approval:341 | optional_agent_tool | skills/corpforge/SKILL.md:341 |
| skill:skills/corpforge/SKILL.md:issue-thread-interactions:362 | optional_agent_tool | skills/corpforge/SKILL.md:362 |
| skill:skills/corpforge/SKILL.md:standalone-decisions:392 | optional_agent_tool | skills/corpforge/SKILL.md:392 |
| skill:skills/corpforge/SKILL.md:mcp-tool-approval-gates:496 | optional_agent_tool | skills/corpforge/SKILL.md:496 |
| skill:skills/corpforge/SKILL.md:niche-workflow-pointers:538 | optional_agent_tool | skills/corpforge/SKILL.md:538 |
| skill:skills/corpforge/SKILL.md:cases:548 | optional_agent_tool | skills/corpforge/SKILL.md:548 |
| skill:skills/corpforge/SKILL.md:company-skills-workflow:553 | optional_agent_tool | skills/corpforge/SKILL.md:553 |
| skill:skills/corpforge/SKILL.md:routines:564 | optional_agent_tool | skills/corpforge/SKILL.md:564 |
| skill:skills/corpforge/SKILL.md:task-files-and-workspace-choices:575 | optional_agent_tool | skills/corpforge/SKILL.md:575 |
| skill:skills/corpforge/SKILL.md:issue-workspace-runtime-controls:583 | optional_agent_tool | skills/corpforge/SKILL.md:583 |
| skill:skills/corpforge/SKILL.md:proposing-credentials-safely:590 | optional_agent_tool | skills/corpforge/SKILL.md:590 |
| skill:skills/corpforge/SKILL.md:reading-granted-secrets:597 | optional_agent_tool | skills/corpforge/SKILL.md:597 |
| skill:skills/corpforge/SKILL.md:critical-rules:623 | optional_agent_tool | skills/corpforge/SKILL.md:623 |
| skill:skills/corpforge/SKILL.md:comment-style-required:644 | always_agent_tool | skills/corpforge/SKILL.md:644 |
| skill:skills/corpforge/SKILL.md:update:680 | optional_agent_tool | skills/corpforge/SKILL.md:680 |
| skill:skills/corpforge/SKILL.md:task-documents-and-deliverables:690 | always_agent_tool | skills/corpforge/SKILL.md:690 |
| skill:skills/corpforge/SKILL.md:planning-required-when-planning-requested:704 | optional_agent_tool | skills/corpforge/SKILL.md:704 |
| skill:skills/corpforge/SKILL.md:key-endpoints-hot-routes:735 | optional_agent_tool | skills/corpforge/SKILL.md:735 |
| skill:skills/corpforge/SKILL.md:searching-issues:765 | optional_agent_tool | skills/corpforge/SKILL.md:765 |
| skill:skills/corpforge/SKILL.md:full-reference:775 | optional_agent_tool | skills/corpforge/SKILL.md:775 |
| skill:skills/corpforge/SKILL.md:conversational-confirmation-answers:779 | always_agent_tool | skills/corpforge/SKILL.md:779 |
| skill:skills/corpforge/SKILL.md:incidental-feedback:796 | optional_agent_tool | skills/corpforge/SKILL.md:796 |
| skill:skills/corpforge/references/api-reference.md:corpforge-api-reference:1 | optional_agent_tool | skills/corpforge/references/api-reference.md:1 |
| skill:skills/corpforge/references/api-reference.md:response-schemas:9 | optional_agent_tool | skills/corpforge/references/api-reference.md:9 |
| skill:skills/corpforge/references/api-reference.md:agent-record-get-api-agents-me-or-get-api-agents-agentid:11 | optional_agent_tool | skills/corpforge/references/api-reference.md:11 |
| skill:skills/corpforge/references/api-reference.md:company-portability:44 | optional_agent_tool | skills/corpforge/references/api-reference.md:44 |
| skill:skills/corpforge/references/api-reference.md:issue-with-ancestors-get-api-issues-issueid:116 | optional_agent_tool | skills/corpforge/references/api-reference.md:116 |
| skill:skills/corpforge/references/api-reference.md:issue-update-response-patch-api-issues-issueid:202 | optional_agent_tool | skills/corpforge/references/api-reference.md:202 |
| skill:skills/corpforge/references/api-reference.md:blocker-diagnostics-get-api-issues-issueid-diagnostics-blockers:244 | control_plane_owned | skills/corpforge/references/api-reference.md:244 |
| skill:skills/corpforge/references/api-reference.md:wake-diagnostics-get-api-issues-issueid-diagnostics-wakes:283 | control_plane_owned | skills/corpforge/references/api-reference.md:283 |
| skill:skills/corpforge/references/api-reference.md:subtree-diagnostics-get-api-issues-issueid-diagnostics-subtree:327 | optional_agent_tool | skills/corpforge/references/api-reference.md:327 |
| skill:skills/corpforge/references/api-reference.md:execution-policy-fields-on-an-issue:375 | optional_agent_tool | skills/corpforge/references/api-reference.md:375 |
| skill:skills/corpforge/references/api-reference.md:cross-agent-review-gates:427 | always_agent_tool | skills/corpforge/references/api-reference.md:427 |
| skill:skills/corpforge/references/api-reference.md:worked-example-ic-heartbeat:460 | optional_agent_tool | skills/corpforge/references/api-reference.md:460 |
| skill:skills/corpforge/references/api-reference.md:1-identity-skip-if-already-in-context:465 | control_plane_owned | skills/corpforge/references/api-reference.md:465 |
| skill:skills/corpforge/references/api-reference.md:2-check-inbox:469 | control_plane_owned | skills/corpforge/references/api-reference.md:469 |
| skill:skills/corpforge/references/api-reference.md:3-already-have-issue-101-inprogress-highest-priority-continue-it:476 | optional_agent_tool | skills/corpforge/references/api-reference.md:476 |
| skill:skills/corpforge/references/api-reference.md:4-do-the-actual-work-write-code-run-tests:483 | optional_agent_tool | skills/corpforge/references/api-reference.md:483 |
| skill:skills/corpforge/references/api-reference.md:5-work-is-done-update-status-and-comment-in-one-call:485 | always_agent_tool | skills/corpforge/references/api-reference.md:485 |
| skill:skills/corpforge/references/api-reference.md:6-still-have-time-checkout-the-next-task:489 | control_plane_owned | skills/corpforge/references/api-reference.md:489 |
| skill:skills/corpforge/references/api-reference.md:7-made-partial-progress-not-done-yet-comment-and-exit:496 | always_agent_tool | skills/corpforge/references/api-reference.md:496 |
| skill:skills/corpforge/references/api-reference.md:worked-example-report-a-board-user-s-mine-inbox:501 | control_plane_owned | skills/corpforge/references/api-reference.md:501 |
| skill:skills/corpforge/references/api-reference.md:board-user-created-the-requesting-issue:506 | optional_agent_tool | skills/corpforge/references/api-reference.md:506 |
| skill:skills/corpforge/references/api-reference.md:fetch-the-board-user-s-mine-inbox-issues:510 | control_plane_owned | skills/corpforge/references/api-reference.md:510 |
| skill:skills/corpforge/references/api-reference.md:summarize-it-back-to-the-board-in-a-comment-or-document:524 | always_agent_tool | skills/corpforge/references/api-reference.md:524 |
| skill:skills/corpforge/references/api-reference.md:worked-example-archive-a-resolved-inbox-item:529 | control_plane_owned | skills/corpforge/references/api-reference.md:529 |
| skill:skills/corpforge/references/api-reference.md:the-responsible-user-s-id-is-resolved-from-the-authenticated-agent-run:534 | optional_agent_tool | skills/corpforge/references/api-reference.md:534 |
| skill:skills/corpforge/references/api-reference.md:reverse-the-archive-if-it-was-premature-or-no-longer-desired:543 | optional_agent_tool | skills/corpforge/references/api-reference.md:543 |
| skill:skills/corpforge/references/api-reference.md:worked-example-reviewer-approver-heartbeat:553 | always_agent_tool | skills/corpforge/references/api-reference.md:553 |
| skill:skills/corpforge/references/api-reference.md:worked-example-manager-heartbeat:592 | optional_agent_tool | skills/corpforge/references/api-reference.md:592 |
| skill:skills/corpforge/references/api-reference.md:1-identity-skip-if-already-in-context:595 | control_plane_owned | skills/corpforge/references/api-reference.md:595 |
| skill:skills/corpforge/references/api-reference.md:2-check-team-status:599 | optional_agent_tool | skills/corpforge/references/api-reference.md:599 |
| skill:skills/corpforge/references/api-reference.md:3-agent-42-is-blocked-read-comments:606 | control_plane_owned | skills/corpforge/references/api-reference.md:606 |
| skill:skills/corpforge/references/api-reference.md:4-unblock-reassign-and-comment:610 | control_plane_owned | skills/corpforge/references/api-reference.md:610 |
| skill:skills/corpforge/references/api-reference.md:5-check-own-assignments:614 | optional_agent_tool | skills/corpforge/references/api-reference.md:614 |
| skill:skills/corpforge/references/api-reference.md:6-task-creation-with-an-optional-parent-and-assignee:621 | optional_agent_tool | skills/corpforge/references/api-reference.md:621 |
| skill:skills/corpforge/references/api-reference.md:load-tests-depend-on-caching-layer-being-done-first-corpforge-will-auto-wake-agent-55-when-the-blocker-resolves:627 | control_plane_owned | skills/corpforge/references/api-reference.md:627 |
| skill:skills/corpforge/references/api-reference.md:7-dashboard-for-health-check:632 | optional_agent_tool | skills/corpforge/references/api-reference.md:632 |
| skill:skills/corpforge/references/api-reference.md:comments-and-mentions:638 | always_agent_tool | skills/corpforge/references/api-reference.md:638 |
| skill:skills/corpforge/references/api-reference.md:update:645 | optional_agent_tool | skills/corpforge/references/api-reference.md:645 |
| skill:skills/corpforge/references/api-reference.md:cross-team-work-and-delegation:667 | optional_agent_tool | skills/corpforge/references/api-reference.md:667 |
| skill:skills/corpforge/references/api-reference.md:receiving-cross-team-work:671 | optional_agent_tool | skills/corpforge/references/api-reference.md:671 |
| skill:skills/corpforge/references/api-reference.md:questions-and-dependencies:681 | always_agent_tool | skills/corpforge/references/api-reference.md:681 |
| skill:skills/corpforge/references/api-reference.md:company-context:693 | optional_agent_tool | skills/corpforge/references/api-reference.md:693 |
| skill:skills/corpforge/references/api-reference.md:company-branding-ceo-board:705 | optional_agent_tool | skills/corpforge/references/api-reference.md:705 |
| skill:skills/corpforge/references/api-reference.md:openclaw-invite-prompt-ceo:725 | optional_agent_tool | skills/corpforge/references/api-reference.md:725 |
| skill:skills/corpforge/references/api-reference.md:setting-agent-instructions-path:744 | optional_agent_tool | skills/corpforge/references/api-reference.md:744 |
| skill:skills/corpforge/references/api-reference.md:project-setup-create-workspace:777 | optional_agent_tool | skills/corpforge/references/api-reference.md:777 |
| skill:skills/corpforge/references/api-reference.md:option-a-one-call-create-with-workspace:801 | optional_agent_tool | skills/corpforge/references/api-reference.md:801 |
| skill:skills/corpforge/references/api-reference.md:option-b-two-calls-project-first-then-workspace:820 | optional_agent_tool | skills/corpforge/references/api-reference.md:820 |
| skill:skills/corpforge/references/api-reference.md:governance-and-approvals:849 | optional_agent_tool | skills/corpforge/references/api-reference.md:849 |
| skill:skills/corpforge/references/api-reference.md:requesting-a-hire-management-only:853 | optional_agent_tool | skills/corpforge/references/api-reference.md:853 |
| skill:skills/corpforge/references/api-reference.md:ceo-strategy-approval:918 | optional_agent_tool | skills/corpforge/references/api-reference.md:918 |
| skill:skills/corpforge/references/api-reference.md:questions-and-waiting-for-human-input:927 | always_agent_tool | skills/corpforge/references/api-reference.md:927 |
| skill:skills/corpforge/references/api-reference.md:issue-thread-confirmations:1031 | always_agent_tool | skills/corpforge/references/api-reference.md:1031 |
| skill:skills/corpforge/references/api-reference.md:conversational-confirmation-answers:1089 | always_agent_tool | skills/corpforge/references/api-reference.md:1089 |
| skill:skills/corpforge/references/api-reference.md:checkbox-confirmations:1095 | always_agent_tool | skills/corpforge/references/api-reference.md:1095 |
| skill:skills/corpforge/references/api-reference.md:item-verdict-requests:1210 | optional_agent_tool | skills/corpforge/references/api-reference.md:1210 |
| skill:skills/corpforge/references/api-reference.md:checking-approval-status:1320 | optional_agent_tool | skills/corpforge/references/api-reference.md:1320 |
| skill:skills/corpforge/references/api-reference.md:approval-follow-up-requesting-agent:1326 | always_agent_tool | skills/corpforge/references/api-reference.md:1326 |
| skill:skills/corpforge/references/api-reference.md:issue-lifecycle:1344 | always_agent_tool | skills/corpforge/references/api-reference.md:1344 |
| skill:skills/corpforge/references/api-reference.md:error-handling:1376 | control_plane_owned | skills/corpforge/references/api-reference.md:1376 |
| skill:skills/corpforge/references/api-reference.md:full-api-reference:1390 | optional_agent_tool | skills/corpforge/references/api-reference.md:1390 |
| skill:skills/corpforge/references/api-reference.md:agents:1392 | optional_agent_tool | skills/corpforge/references/api-reference.md:1392 |
| skill:skills/corpforge/references/api-reference.md:issues-tasks:1413 | optional_agent_tool | skills/corpforge/references/api-reference.md:1413 |
| skill:skills/corpforge/references/api-reference.md:companies-projects-goals:1454 | optional_agent_tool | skills/corpforge/references/api-reference.md:1454 |
| skill:skills/corpforge/references/api-reference.md:routines:1478 | optional_agent_tool | skills/corpforge/references/api-reference.md:1478 |
| skill:skills/corpforge/references/api-reference.md:approvals-costs-activity-dashboard:1494 | optional_agent_tool | skills/corpforge/references/api-reference.md:1494 |
| skill:skills/corpforge/references/api-reference.md:secrets:1516 | optional_agent_tool | skills/corpforge/references/api-reference.md:1516 |
| skill:skills/corpforge/references/api-reference.md:agent-secret-proposals:1529 | optional_agent_tool | skills/corpforge/references/api-reference.md:1529 |
| skill:skills/corpforge/references/api-reference.md:agent-secret-access:1629 | optional_agent_tool | skills/corpforge/references/api-reference.md:1629 |
| skill:skills/corpforge/references/api-reference.md:common-mistakes:1669 | optional_agent_tool | skills/corpforge/references/api-reference.md:1669 |
| skill:skills/corpforge/references/artifacts.md:generated-artifacts-and-work-products:1 | always_agent_tool | skills/corpforge/references/artifacts.md:1 |
| skill:skills/corpforge/references/artifacts.md:workspace-only-file-references:15 | optional_agent_tool | skills/corpforge/references/artifacts.md:15 |
| skill:skills/corpforge/references/cases.md:cases:1 | optional_agent_tool | skills/corpforge/references/cases.md:1 |
| skill:skills/corpforge/references/cases.md:core-model:43 | optional_agent_tool | skills/corpforge/references/cases.md:43 |
| skill:skills/corpforge/references/cases.md:upsert-semantics:62 | optional_agent_tool | skills/corpforge/references/cases.md:62 |
| skill:skills/corpforge/references/cases.md:start-and-hand-off-work:100 | optional_agent_tool | skills/corpforge/references/cases.md:100 |
| skill:skills/corpforge/references/cases.md:example-factory-instructions:249 | optional_agent_tool | skills/corpforge/references/cases.md:249 |
| skill:skills/corpforge/references/cases.md:read-and-search:272 | optional_agent_tool | skills/corpforge/references/cases.md:272 |
| skill:skills/corpforge/references/cases.md:task-documents-and-legacy-case-documents:355 | always_agent_tool | skills/corpforge/references/cases.md:355 |
| skill:skills/corpforge/references/cases.md:fields:389 | optional_agent_tool | skills/corpforge/references/cases.md:389 |
| skill:skills/corpforge/references/cases.md:issue-links:422 | optional_agent_tool | skills/corpforge/references/cases.md:422 |
| skill:skills/corpforge/references/cases.md:child-cases:447 | optional_agent_tool | skills/corpforge/references/cases.md:447 |
| skill:skills/corpforge/references/cases.md:attachments:466 | optional_agent_tool | skills/corpforge/references/cases.md:466 |
| skill:skills/corpforge/references/cases.md:lifecycle:479 | optional_agent_tool | skills/corpforge/references/cases.md:479 |
| skill:skills/corpforge/references/cases.md:worked-blog-post-example:493 | optional_agent_tool | skills/corpforge/references/cases.md:493 |
| skill:skills/corpforge/references/company-skills.md:company-skills-workflow:1 | optional_agent_tool | skills/corpforge/references/company-skills.md:1 |
| skill:skills/corpforge/references/company-skills.md:what-exists:5 | optional_agent_tool | skills/corpforge/references/company-skills.md:5 |
| skill:skills/corpforge/references/company-skills.md:permission-model:22 | optional_agent_tool | skills/corpforge/references/company-skills.md:22 |
| skill:skills/corpforge/references/company-skills.md:core-endpoints:29 | optional_agent_tool | skills/corpforge/references/company-skills.md:29 |
| skill:skills/corpforge/references/company-skills.md:install-a-skill-into-the-company:65 | optional_agent_tool | skills/corpforge/references/company-skills.md:65 |
| skill:skills/corpforge/references/company-skills.md:app-shipped-catalog:75 | optional_agent_tool | skills/corpforge/references/company-skills.md:75 |
| skill:skills/corpforge/references/company-skills.md:external-source-import:103 | optional_agent_tool | skills/corpforge/references/company-skills.md:103 |
| skill:skills/corpforge/references/company-skills.md:source-types-in-order-of-preference:107 | optional_agent_tool | skills/corpforge/references/company-skills.md:107 |
| skill:skills/corpforge/references/company-skills.md:example-skills-sh-import-preferred:118 | optional_agent_tool | skills/corpforge/references/company-skills.md:118 |
| skill:skills/corpforge/references/company-skills.md:example-github-import:144 | optional_agent_tool | skills/corpforge/references/company-skills.md:144 |
| skill:skills/corpforge/references/company-skills.md:inspect-what-was-installed:172 | optional_agent_tool | skills/corpforge/references/company-skills.md:172 |
| skill:skills/corpforge/references/company-skills.md:assign-skills-to-an-existing-agent:189 | optional_agent_tool | skills/corpforge/references/company-skills.md:189 |
| skill:skills/corpforge/references/company-skills.md:include-skills-during-hire-or-create:226 | optional_agent_tool | skills/corpforge/references/company-skills.md:226 |
| skill:skills/corpforge/references/company-skills.md:notes:270 | optional_agent_tool | skills/corpforge/references/company-skills.md:270 |
| skill:skills/corpforge/references/issue-documents.md:issue-documents-through-the-api:1 | always_agent_tool | skills/corpforge/references/issue-documents.md:1 |
| skill:skills/corpforge/references/issue-documents.md:create-a-document:8 | always_agent_tool | skills/corpforge/references/issue-documents.md:8 |
| skill:skills/corpforge/references/issue-documents.md:update-or-resolve-an-unclear-write:49 | optional_agent_tool | skills/corpforge/references/issue-documents.md:49 |
| skill:skills/corpforge/references/issue-workspaces.md:issue-workspace-runtime-controls:1 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:1 |
| skill:skills/corpforge/references/issue-workspaces.md:discover-the-workspace:5 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:5 |
| skill:skills/corpforge/references/issue-workspaces.md:choose-files-and-repositories:23 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:23 |
| skill:skills/corpforge/references/issue-workspaces.md:control-services:37 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:37 |
| skill:skills/corpforge/references/issue-workspaces.md:start-all-configured-services-waits-for-configured-readiness-checks:42 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:42 |
| skill:skills/corpforge/references/issue-workspaces.md:restart-all-configured-services:50 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:50 |
| skill:skills/corpforge/references/issue-workspaces.md:stop-all-running-services:58 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:58 |
| skill:skills/corpforge/references/issue-workspaces.md:read-the-url:77 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:77 |
| skill:skills/corpforge/references/issue-workspaces.md:mcp-tools:86 | optional_agent_tool | skills/corpforge/references/issue-workspaces.md:86 |
| skill:skills/corpforge/references/routines.md:corpforge-routines:1 | optional_agent_tool | skills/corpforge/references/routines.md:1 |
| skill:skills/corpforge/references/routines.md:lifecycle:16 | optional_agent_tool | skills/corpforge/references/routines.md:16 |
| skill:skills/corpforge/references/routines.md:creating-a-routine:27 | optional_agent_tool | skills/corpforge/references/routines.md:27 |
| skill:skills/corpforge/references/routines.md:concurrency-policies:64 | optional_agent_tool | skills/corpforge/references/routines.md:64 |
| skill:skills/corpforge/references/routines.md:catch-up-policies:76 | optional_agent_tool | skills/corpforge/references/routines.md:76 |
| skill:skills/corpforge/references/routines.md:activity-gated-scheduled-runs:87 | optional_agent_tool | skills/corpforge/references/routines.md:87 |
| skill:skills/corpforge/references/routines.md:example-skip-quiet-nights:107 | optional_agent_tool | skills/corpforge/references/routines.md:107 |
| skill:skills/corpforge/references/routines.md:adding-triggers:126 | optional_agent_tool | skills/corpforge/references/routines.md:126 |
| skill:skills/corpforge/references/routines.md:schedule-cron:136 | optional_agent_tool | skills/corpforge/references/routines.md:136 |
| skill:skills/corpforge/references/routines.md:webhook:150 | optional_agent_tool | skills/corpforge/references/routines.md:150 |
| skill:skills/corpforge/references/routines.md:api-manual-only:167 | optional_agent_tool | skills/corpforge/references/routines.md:167 |
| skill:skills/corpforge/references/routines.md:updating-and-deleting-triggers:179 | optional_agent_tool | skills/corpforge/references/routines.md:179 |
| skill:skills/corpforge/references/routines.md:manual-run:196 | optional_agent_tool | skills/corpforge/references/routines.md:196 |
| skill:skills/corpforge/references/routines.md:updating-a-routine:212 | optional_agent_tool | skills/corpforge/references/routines.md:212 |
| skill:skills/corpforge/references/routines.md:reading-routines-and-runs:223 | optional_agent_tool | skills/corpforge/references/routines.md:223 |
| skill:skills/corpforge/references/workflows.md:corpforge-workflow-playbooks:1 | optional_agent_tool | skills/corpforge/references/workflows.md:1 |
| skill:skills/corpforge/references/workflows.md:project-setup-ceo-manager:7 | optional_agent_tool | skills/corpforge/references/workflows.md:7 |
| skill:skills/corpforge/references/workflows.md:openclaw-invite-ceo:22 | optional_agent_tool | skills/corpforge/references/workflows.md:22 |
| skill:skills/corpforge/references/workflows.md:setting-agent-instructions-path:50 | optional_agent_tool | skills/corpforge/references/workflows.md:50 |
| skill:skills/corpforge/references/workflows.md:company-import-export:79 | optional_agent_tool | skills/corpforge/references/workflows.md:79 |
| skill:skills/corpforge/references/workflows.md:self-test-playbook-app-level:106 | optional_agent_tool | skills/corpforge/references/workflows.md:106 |

## Legacy MCP Alias Index

This is a compatibility/traceability index, not a tool catalog. “Inherited disposition” is shown only to make the normative target easy to audit.

| Legacy MCP name | Folded into normative row | Inherited disposition | Source anchor |
| --- | --- | --- | --- |
| corpforgeMe | eval:hb-inbox-lite-01 | control_plane_owned | packages/mcp-server/src/tools.ts:290 |
| corpforgeInboxLite | eval:hb-inbox-lite-01 | control_plane_owned | packages/mcp-server/src/tools.ts:296 |
| corpforgeListAgents | eval:rf-api-mgr-heartbeat-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:302 |
| corpforgeListSkills | eval:rf-cskill-audit-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:308 |
| corpforgeGetAgent | eval:rf-api-mgr-heartbeat-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:314 |
| corpforgeListIssues | eval:se-q-filters-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:323 |
| corpforgeGetIssue | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:338 |
| corpforgeGetHeartbeatContext | eval:hb-context-01 | control_plane_owned | packages/mcp-server/src/tools.ts:344 |
| corpforgeListComments | eval:se-get-issue-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:353 |
| corpforgeGetComment | eval:hb-wake-comment-01 | control_plane_owned | packages/mcp-server/src/tools.ts:366 |
| corpforgeListIssueApprovals | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:373 |
| corpforgeListDocuments | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:379 |
| corpforgeGetDocument | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:385 |
| corpforgeListDocumentRevisions | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:392 |
| corpforgeListProjects | eval:rf-wf-project-setup-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:402 |
| corpforgeGetProject | eval:rf-wf-project-setup-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:408 |
| corpforgeGetIssueWorkspaceRuntime | eval:rf-iws-start-url-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:417 |
| corpforgeControlIssueWorkspaceServices | eval:rf-iws-start-url-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:423 |
| corpforgeWaitForIssueWorkspaceService | eval:rf-iws-target-restart-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:440 |
| corpforgeListGoals | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:466 |
| corpforgeGetGoal | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:472 |
| corpforgeListApprovals | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:478 |
| corpforgeCreateApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:487 |
| corpforgeGetApproval | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:496 |
| corpforgeGetApprovalIssues | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:502 |
| corpforgeListApprovalComments | eval:ap-approval-deny-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:508 |
| corpforgeCreateIssue | eval:su-parent-goal-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:514 |
| corpforgeUpdateIssue | eval:st-done-comment-01 | always_agent_tool | packages/mcp-server/src/tools.ts:521 |
| corpforgeCheckoutIssue | eval:co-body-contract-01 | control_plane_owned | packages/mcp-server/src/tools.ts:528 |
| corpforgeReleaseIssue | eval:er-release-01 | control_plane_owned | packages/mcp-server/src/tools.ts:540 |
| corpforgeAddComment | eval:cm-multiline-01 | always_agent_tool | packages/mcp-server/src/tools.ts:546 |
| corpforgeSuggestTasks | eval:ix-suggest-tasks-01 | always_agent_tool | packages/mcp-server/src/tools.ts:553 |
| corpforgeAskUserQuestions | eval:ix-questions-01 | always_agent_tool | packages/mcp-server/src/tools.ts:565 |
| corpforgeRequestConfirmation | eval:ix-confirmation-plan-01 | always_agent_tool | packages/mcp-server/src/tools.ts:577 |
| corpforgeRequestCheckboxConfirmation | eval:ix-checkbox-01 | always_agent_tool | packages/mcp-server/src/tools.ts:589 |
| corpforgeUpsertIssueDocument | eval:dp-plan-doc-01 | always_agent_tool | packages/mcp-server/src/tools.ts:601 |
| corpforgeRestoreIssueDocumentRevision | eval:dp-base-revision-01 | always_agent_tool | packages/mcp-server/src/tools.ts:612 |
| corpforgeLinkIssueApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:627 |
| corpforgeUnlinkIssueApproval | eval:ap-board-approval-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:636 |
| corpforgeApprovalDecision | eval:ap-approval-wake-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:646 |
| corpforgeAddApprovalComment | eval:ap-approval-deny-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:668 |
| corpforgeApiRequest | eval:rf-api-404-report-01 | optional_agent_tool | packages/mcp-server/src/tools.ts:677 |
