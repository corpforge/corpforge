import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@corpforge/adapter-utils";
import { createProviderStoppedBoundary } from "@corpforge/adapter-utils/provider-stopped-boundary";
import {
  adapterExecutionTargetIsRemote,
  ensureAdapterExecutionTargetCommandResolvable,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetCommandForLogs,
  runAdapterExecutionTargetProcess,
} from "@corpforge/adapter-utils/execution-target";
import {
  asNumber,
  asString,
  asStringArray,
  buildCorpforgeEnv,
  buildInvocationEnvForLogs,
  buildRuntimeToolsEnv,
  CORPFORGE_API_BODY_RULE,
  DEFAULT_CORPFORGE_AGENT_PROMPT_TEMPLATE,
  DEFAULT_CORPFORGE_CONVERSATION_PROMPT_TEMPLATE,
  ensureAbsoluteDirectory,
  ensurePathInEnv,
  hydrateFreshSessionHandoff,
  isCorpforgeRecoveryWakePayload,
  isCorpforgeSkillSourceMissing,
  joinPromptSections,
  materializeCorpforgeSkillCopy,
  parseObject,
  readCorpforgeIssueWorkModeFromContext,
  readCorpforgeRuntimeSkillEntries,
  refreshCorpforgeWorkspaceEnvForExecution,
  renderTemplate,
  resolveLegacyCorpforgeDesiredSkillNames,
  selectCorpforgePromptSections,
  selectInitialCommunicationGuidance,
} from "@corpforge/adapter-utils/server-utils";
import { DEFAULT_KIRO_LOCAL_MODEL, DEFAULT_KIRO_USD_PER_CREDIT, resolveKiroEffort } from "../index.js";
import { resolveKiroCommand } from "./command.js";
import {
  extractKiroRuntimeEvents,
  isKiroAuthRequiredError,
  isKiroNetworkError,
  isKiroSessionUnrecoverableError,
  parseKiroStream,
} from "./parse.js";
import { hasKiroAgentArg, prepareKiroRuntimeMcp, type KiroRuntimeMcp } from "./runtime-mcp.js";
import { firstNonEmptyLine } from "./utils.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Forward stdout to the run log and map each complete line to a live event.
 * Assistant text arrives as token-sized chunks, so it is buffered into one
 * event per message.
 */
function createEventForwardingLog(
  onLog: AdapterExecutionContext["onLog"],
  onEvent: AdapterExecutionContext["onEvent"],
): { log: AdapterExecutionContext["onLog"]; flush: () => Promise<void> } {
  if (!onEvent) return { log: onLog, flush: async () => {} };
  let buffer = "";
  let message = "";
  const flushMessage = async () => {
    const content = message.trim();
    message = "";
    if (content) {
      await onEvent({ eventType: "assistant", stream: "stdout", message: content, payload: { content } });
    }
  };
  const emitLine = async (line: string) => {
    for (const event of extractKiroRuntimeEvents(line.trim())) {
      if (event.eventType === "assistant") {
        message += event.message ?? "";
        continue;
      }
      await flushMessage();
      await onEvent({ eventType: event.eventType, stream: "stdout", payload: event.payload });
    }
  };
  return {
    log: async (stream, chunk) => {
      await onLog(stream, chunk);
      if (stream !== "stdout") return;
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        await emitLine(line);
      }
    },
    flush: async () => {
      const remaining = buffer;
      buffer = "";
      await emitLine(remaining);
      await flushMessage();
    },
  };
}

function renderRuntimeNotes(env: Record<string, string>): string {
  const keys = Object.keys(env)
    .filter((key) => key.startsWith("CORPFORGE_"))
    .sort();
  const sections: string[] = [];
  if (keys.length > 0) {
    sections.push(
      [
        "CorpForge runtime note:",
        `The following CORPFORGE_* environment variables are available in this run: ${keys.join(", ")}`,
        "Do not assume these variables are missing without checking your shell environment.",
      ].join("\n"),
    );
  }
  if (env.CORPFORGE_API_URL?.trim() && env.CORPFORGE_API_KEY?.trim()) {
    sections.push(
      [
        "CorpForge API access note:",
        "Use shell commands with curl to make CorpForge API requests when needed.",
        "Include X-Corpforge-Run-Id on mutating requests.",
        CORPFORGE_API_BODY_RULE,
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

/**
 * Copy the selected skills into a per-run directory. Kiro only discovers skills
 * under `.kiro/`, in the workspace or the user's home, so instead of writing
 * there the prompt names this directory.
 */
async function prepareRunSkills(
  config: Record<string, unknown>,
  onLog: AdapterExecutionContext["onLog"],
): Promise<{ root: string; names: string[] } | null> {
  const entries = await readCorpforgeRuntimeSkillEntries(config, moduleDir);
  const desired = new Set(resolveLegacyCorpforgeDesiredSkillNames(config, entries));
  const selected = entries.filter((entry) => desired.has(entry.key) && !isCorpforgeSkillSourceMissing(entry));
  if (selected.length === 0) return null;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "corpforge-kiro-skills-"));
  const names: string[] = [];
  for (const entry of selected) {
    try {
      await materializeCorpforgeSkillCopy(entry.source, path.join(root, entry.runtimeName));
      names.push(entry.runtimeName);
    } catch (err) {
      await onLog(
        "stderr",
        `[corpforge] Failed to prepare Kiro skill "${entry.key}": ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  return { root, names };
}

function renderSkillsNote(skills: { root: string; names: string[] } | null): string {
  if (!skills || skills.names.length === 0) return "";
  return [
    "CorpForge has materialized selected runtime skills for this run.",
    `Skill root for this run: ${skills.root}`,
    `Selected skills: ${skills.names.join(", ")}`,
    "When a task calls for one of these skills, read its SKILL.md from this root and follow it. Resolve referenced scripts and files relative to that skill. Use this run's root even when an earlier turn used a different path.",
  ].join("\n");
}

function resolveUsdPerCredit(config: Record<string, unknown>): number {
  const value = asNumber(config.usdPerCredit, DEFAULT_KIRO_USD_PER_CREDIT);
  return value >= 0 ? value : DEFAULT_KIRO_USD_PER_CREDIT;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  if (adapterExecutionTargetIsRemote(executionTarget)) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "adapter_engine_unavailable",
      errorMessage: "Kiro CLI only runs in the local environment. Assign this agent to a local environment.",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };
  }

  const { runId, agent, runtime, config, context, onLog, onMeta, onEvent, onSpawn, authToken } = ctx;
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_CORPFORGE_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_CORPFORGE_AGENT_PROMPT_TEMPLATE,
  );
  const model = asString(config.model, "").trim() || DEFAULT_KIRO_LOCAL_MODEL;
  const effort = resolveKiroEffort(asString(config.effort, ""), model);

  const workspaceContext = parseObject(context.corpforgeWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.corpforgeWorkspaces)
    ? context.corpforgeWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {
    ...buildCorpforgeEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };
  env.CORPFORGE_RUN_ID = runId;
  const contextString = (...keys: string[]): string => {
    for (const key of keys) {
      const value = context[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  };
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const contextEnv: Record<string, string> = {
    CORPFORGE_TASK_ID: contextString("taskId", "issueId"),
    CORPFORGE_ISSUE_WORK_MODE: readCorpforgeIssueWorkModeFromContext(context) ?? "",
    CORPFORGE_WAKE_REASON: contextString("wakeReason"),
    CORPFORGE_WAKE_COMMENT_ID: contextString("wakeCommentId", "commentId"),
    CORPFORGE_APPROVAL_ID: contextString("approvalId"),
    CORPFORGE_APPROVAL_STATUS: contextString("approvalStatus"),
    CORPFORGE_LINKED_ISSUE_IDS: linkedIssueIds.join(","),
  };
  for (const [key, value] of Object.entries(contextEnv)) {
    if (value) env[key] = value;
  }
  refreshCorpforgeWorkspaceEnvForExecution({
    env,
    envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceSource,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceHints,
    agentHome,
    executionTargetIsRemote: false,
    executionCwd: cwd,
  });
  const hasExplicitApiKey =
    typeof envConfig.CORPFORGE_API_KEY === "string" && envConfig.CORPFORGE_API_KEY.trim().length > 0;
  if (!hasExplicitApiKey && authToken) env.CORPFORGE_API_KEY = authToken;
  if (!env.NO_COLOR?.trim()) env.NO_COLOR = "1";

  const runtimeEnv = Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...process.env, ...env })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const command = await resolveKiroCommand(config, runtimeEnv);
  await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, runtimeEnv);
  const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
  const extraArgs = (() => {
    const fromExtraArgs = asStringArray(config.extraArgs);
    return fromExtraArgs.length > 0 ? fromExtraArgs : asStringArray(config.args);
  })();

  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
  const canResumeSession =
    runtimeSessionId.length > 0 &&
    (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(cwd));
  const sessionId = canResumeSession ? runtimeSessionId : null;
  if (runtimeSessionId && !canResumeSession) {
    await onLog(
      "stdout",
      `[corpforge] Kiro session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${cwd}".\n`,
    );
  }

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  let instructionsPrefix = "";
  if (instructionsFilePath) {
    try {
      const contents = await fs.readFile(instructionsFilePath, "utf8");
      const instructionsDir = `${path.dirname(instructionsFilePath)}/`;
      instructionsPrefix =
        `${contents}\n\n` +
        `The above agent instructions were loaded from ${instructionsFilePath}. ` +
        `Resolve any relative file references from ${instructionsDir}. ` +
        `This base directory is authoritative for sibling instruction files such as ` +
        `./HEARTBEAT.md, ./SOUL.md, and ./TOOLS.md; do not resolve those from the parent agent directory.\n\n`;
    } catch (err) {
      await onLog(
        "stdout",
        `[corpforge] Warning: could not read agent instructions file "${instructionsFilePath}": ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };
  const skills = await prepareRunSkills(config, onLog);
  const runtimeMcpServers = ctx.runtimeMcp?.getServers() ?? [];
  let runtimeMcp: KiroRuntimeMcp | null = null;

  const buildArgs = (resumeSessionId: string | null) => {
    const args = [
      "chat",
      // v3 is the engine that emits this stream format and honors --trust-workspace.
      "--agent-engine",
      "v3",
      "--no-interactive",
      "--trust-all-tools",
      "--trust-workspace",
      "--output-format",
      "stream-json",
      "--model",
      model,
    ];
    if (effort) args.push("--effort", effort);
    if (runtimeMcp) args.push("--agent", runtimeMcp.agentName);
    if (resumeSessionId) args.push("--resume-id", resumeSessionId);
    args.push(...extraArgs);
    return args;
  };

  const runAttempt = async (resumeSessionId: string | null) => {
    const resumedSession = Boolean(resumeSessionId);
    await hydrateFreshSessionHandoff(ctx, { resumedSession });
    const sections = selectCorpforgePromptSections(context, { resumedSession, includeCommunicationGuidance: false });
    const bootstrapPrompt = !resumedSession && bootstrapPromptTemplate.trim()
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
    const heartbeatPrompt =
      (resumedSession && sections.wakePrompt.length > 0) || isCorpforgeRecoveryWakePayload(context.corpforgeWake)
        ? ""
        : renderTemplate(promptTemplate, templateData);
    const sessionHandoffNote = asString(context.corpforgeSessionHandoffMarkdown, "").trim();
    const runtimeNotes = renderRuntimeNotes(env);
    const prompt = joinPromptSections([
      selectInitialCommunicationGuidance(context, { resumedSession }),
      instructionsPrefix,
      bootstrapPrompt,
      sections.wakePrompt,
      sections.taskContextNote,
      sessionHandoffNote,
      renderSkillsNote(skills),
      runtimeNotes,
      heartbeatPrompt,
    ]);
    const args = buildArgs(resumeSessionId);
    if (onMeta) {
      await onMeta({
        adapterType: "kiro_local",
        command: resolvedCommand,
        cwd,
        commandNotes: [
          "Prompt is passed to Kiro on stdin.",
          "Added --trust-all-tools and --trust-workspace so the unattended run never waits for a prompt.",
          ...(skills ? [`Prepared ${skills.names.length} skill(s) at ${skills.root}.`] : []),
          ...(runtimeMcp
            ? [`Added ${runtimeMcp.serverNames.length} CorpForge run MCP server(s) through a run agent file: ${runtimeMcp.serverNames.join(", ")}.`]
            : []),
          ...(instructionsPrefix ? [`Prepended agent instructions from ${instructionsFilePath}.`] : []),
        ],
        commandArgs: args,
        env: buildInvocationEnvForLogs(env, { runtimeEnv, includeRuntimeKeys: ["HOME"], resolvedCommand }),
        prompt,
        promptMetrics: {
          promptChars: prompt.length,
          instructionsChars: instructionsPrefix.length,
          bootstrapPromptChars: bootstrapPrompt.length,
          wakePromptChars: sections.wakePrompt.length,
          taskContextChars: sections.taskContextNote.length,
          sessionHandoffChars: sessionHandoffNote.length,
          runtimeNoteChars: runtimeNotes.length,
          heartbeatPromptChars: heartbeatPrompt.length,
        },
        context,
      });
    }

    const forwarder = createEventForwardingLog(onLog, onEvent);
    const proc = await runAdapterExecutionTargetProcess(runId, executionTarget, command, args, {
      onProcessStopped: providerStop.beginInvocation(),
      cwd,
      env: { ...env, ...runtimeMcp?.env },
      stdin: prompt,
      timeoutSec,
      graceSec,
      onSpawn,
      onRuntimeProgress: ctx.onRuntimeProgress,
      onLog: forwarder.log,
    });
    await forwarder.flush();
    return { proc, parsed: parseKiroStream(proc.stdout) };
  };

  const usdPerCredit = resolveUsdPerCredit(config);

  const toResult = (
    { proc, parsed }: Awaited<ReturnType<typeof runAttempt>>,
    isRetry = false,
  ): AdapterExecutionResult => {
    const failed = proc.exitCode !== 0 || parsed.errorMessage !== null;
    const failureText = `${parsed.errorMessage ?? ""}\n${proc.stderr}`;
    const errorCode = proc.errorCode
      ? proc.errorCode
      : failed && isKiroAuthRequiredError(failureText)
        ? "kiro_auth_required"
        : failed && !proc.timedOut && isKiroNetworkError(
            parsed.errorMessage ? `${parsed.errorType ?? ""}\n${parsed.errorMessage}` : proc.stderr,
          )
          ? "kiro_network_unavailable"
          : null;
    // A retry starts fresh: never fall back to the session that could not load.
    const resolvedSessionId = parsed.sessionId ?? (isRetry ? null : sessionId);
    const costUsd = parsed.credits === null ? null : parsed.credits * usdPerCredit;
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: proc.timedOut,
      errorMessage: proc.timedOut
        ? `Timed out after ${timeoutSec}s`
        : failed
          ? parsed.errorMessage ||
            firstNonEmptyLine(proc.stderr) ||
            (proc.signal ? `Kiro was terminated by signal ${proc.signal}` : `Kiro exited with code ${proc.exitCode ?? -1}`)
          : null,
      errorCode,
      errorFamily: errorCode === "kiro_network_unavailable" ? "network_unavailable" : null,
      sessionId: resolvedSessionId,
      sessionDisplayId: resolvedSessionId,
      sessionParams: resolvedSessionId
        ? {
            sessionId: resolvedSessionId,
            cwd,
            ...(workspaceId ? { workspaceId } : {}),
            ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
            ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
          }
        : null,
      clearSession: isRetry && !resolvedSessionId,
      provider: "kiro",
      biller: "kiro",
      model,
      billingType: "credits",
      usageBasis: "per_run",
      usageComplete: true,
      costUsd,
      costStatus: costUsd === null ? "unpriced" : "estimated",
      ...(costUsd === null
        ? {}
        : {
            pricingProvenance: {
              source: "rate_card" as const,
              evidence: `${parsed.credits} Kiro credits at $${usdPerCredit} per credit`,
            },
          }),
      resultJson: {
        credits: parsed.credits,
        toolCalls: parsed.toolCalls,
        toolResults: parsed.toolResults,
        ...(failed ? { stderr: proc.stderr } : {}),
      },
      summary: parsed.summary,
    };
  };

  try {
    if (runtimeMcpServers.length > 0 && hasKiroAgentArg(extraArgs)) {
      await onLog(
        "stderr",
        "[corpforge] This agent selects its own Kiro agent with --agent, so CorpForge connection tools are not available in this run.\n",
      );
    } else {
      runtimeMcp = await prepareKiroRuntimeMcp({ runId, servers: runtimeMcpServers, env: runtimeEnv });
    }
    const initial = await runAttempt(sessionId);
    if (sessionId && !initial.proc.timedOut && isKiroSessionUnrecoverableError(initial.parsed)) {
      await onLog("stdout", `[corpforge] Kiro resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`);
      return toResult(await runAttempt(null), true);
    }
    return toResult(initial);
  } finally {
    try {
      await providerStop.collectBeforeRestore();
    } finally {
      if (skills) await fs.rm(skills.root, { recursive: true, force: true }).catch(() => undefined);
      if (runtimeMcp) await fs.rm(runtimeMcp.agentFile, { force: true }).catch(() => undefined);
    }
  }
}
