import fs from "node:fs/promises";
import path from "node:path";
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
  joinPromptSections,
  parseObject,
  readCorpforgeIssueWorkModeFromContext,
  refreshCorpforgeWorkspaceEnvForExecution,
  renderTemplate,
  runningProcesses,
  selectCorpforgePromptSections,
  selectInitialCommunicationGuidance,
  signalRunningProcess,
} from "@corpforge/adapter-utils/server-utils";
import { DEFAULT_ANTIGRAVITY_LOCAL_MODEL } from "../index.js";
import { ANTIGRAVITY_DEFAULT_ENV, resolveAntigravityCommand } from "./command.js";
import {
  EXTRA_ARGS_UNSUPPORTED_CODE,
  findSharedStoreOption,
  readAntigravityExtraArgs,
  sharedStoreOptionMessage,
} from "./extra-args.js";
import {
  createAntigravityUsageCounter,
  extractAntigravityRuntimeEvents,
  isAntigravityAuthRequiredError,
  isAntigravityNetworkError,
  isAntigravitySessionUnrecoverableError,
  parseAntigravityStream,
} from "./parse.js";
import {
  prepareAntigravityRunDirectory,
  removeAntigravityRunDirectory,
  type AntigravityRunDirectory,
} from "./run-directory.js";
import {
  AUTH_REQUIRED_CODE,
  NETWORK_UNAVAILABLE_CODE,
  readAntigravitySignInProblem,
  SIGN_IN_CHECK_TIMEOUT_SEC,
  SIGN_IN_HINT,
} from "./sign-in.js";
import {
  buildAntigravityLoginStatusArgs,
  isAntigravityStoreUnsupportedError,
  prepareAntigravityStore,
  STORE_UNSUPPORTED_CODE,
  STORE_UNSUPPORTED_HINT,
  STORE_UNSUPPORTED_MESSAGE,
} from "./store.js";
import { firstNonEmptyLine } from "./utils.js";

const AUTH_REQUIRED_MESSAGE = `Antigravity CLI is not signed in. ${SIGN_IN_HINT}`;

function createEventForwardingLog(
  onLog: AdapterExecutionContext["onLog"],
  onEvent: AdapterExecutionContext["onEvent"],
  onLine: (line: string) => void,
): { log: AdapterExecutionContext["onLog"]; flush: () => Promise<void> } {
  let buffer = "";
  let message = "";
  const flushMessage = async () => {
    const content = message.trim();
    message = "";
    if (content && onEvent) {
      await onEvent({ eventType: "assistant", stream: "stdout", message: content, payload: { content } });
    }
  };
  const emitLine = async (line: string) => {
    onLine(line);
    if (!onEvent) return;
    for (const event of extractAntigravityRuntimeEvents(line.trim())) {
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

function renderSkillsNote(directory: AntigravityRunDirectory | null): string {
  if (!directory || directory.skillNames.length === 0) return "";
  return [
    "CorpForge has materialized selected runtime skills for this run.",
    `Skill root for this run: ${directory.skillsRoot}`,
    `Selected skills: ${directory.skillNames.join(", ")}`,
    "When a task calls for one of these skills, read its SKILL.md from this root and follow it. Use this run's root even when an earlier turn used a different path.",
  ].join("\n");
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
      errorMessage: "Antigravity CLI only runs in the local environment. Assign this agent to a local environment.",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };
  }

  const { runId, agent, runtime, config, context, onLog, onMeta, onEvent, authToken } = ctx;
  const extraArgs = readAntigravityExtraArgs(config);
  const failBeforeRun = (errorCode: string, errorMessage: string, exitCode: number | null = 1): AdapterExecutionResult => ({
    exitCode,
    signal: null,
    timedOut: false,
    errorCode,
    errorMessage,
    errorFamily: errorCode === NETWORK_UNAVAILABLE_CODE ? "network_unavailable" : null,
    sessionId: asString(parseObject(runtime.sessionParams).sessionId, runtime.sessionId ?? "") || null,
    sessionParams: runtime.sessionParams,
    sessionDisplayId: runtime.sessionDisplayId,
  });
  const sharedStoreOption = findSharedStoreOption(extraArgs);
  if (sharedStoreOption) return failBeforeRun(EXTRA_ARGS_UNSUPPORTED_CODE, sharedStoreOptionMessage(sharedStoreOption));

  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_CORPFORGE_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_CORPFORGE_AGENT_PROMPT_TEMPLATE,
  );
  const model = asString(config.model, "").trim() || DEFAULT_ANTIGRAVITY_LOCAL_MODEL;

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
  for (const [key, value] of Object.entries(ANTIGRAVITY_DEFAULT_ENV)) {
    if (!env[key]?.trim()) env[key] = value;
  }

  const runtimeEnv = Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...process.env, ...env })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const command = await resolveAntigravityCommand(config, runtimeEnv);
  await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, runtimeEnv);
  const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);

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
      `[corpforge] Antigravity conversation "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${cwd}".\n`,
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
  const { args: storeArgs, sessionLinkError } = await prepareAntigravityStore(runtimeEnv);
  let runDirectory: AntigravityRunDirectory | null = null;

  const cancelled = (result = failBeforeRun("cancelled", "", null)): AdapterExecutionResult => ({
    ...result,
    errorCode: "cancelled",
    errorMessage: "Antigravity execution was cancelled",
    errorFamily: null,
    resultJson: {
      ...result.resultJson,
      executionCancellation: { state: "acknowledged", acknowledgedAt: new Date().toISOString() },
    },
  });

  const runAgy = async (
    args: string[],
    options: Pick<
      Parameters<typeof runAdapterExecutionTargetProcess>[4],
      "stdin" | "timeoutSec" | "graceSec" | "onLog" | "onRuntimeProgress"
    >,
  ) => {
    let spawnRecorded = Promise.resolve();
    let killTimer: NodeJS.Timeout | undefined;
    const kill = () => {
      const running = runningProcesses.get(runId);
      if (running) signalRunningProcess(running, "SIGKILL");
    };
    const killAfterGrace = () => {
      killTimer = setTimeout(kill, options.graceSec * 1000);
    };
    ctx.signal?.addEventListener("abort", killAfterGrace, { once: true });
    try {
      return await runAdapterExecutionTargetProcess(runId, executionTarget, command, args, {
        ...options,
        onProcessStopped: providerStop.beginInvocation(),
        cwd,
        env,
        onSpawn: (meta) => {
          spawnRecorded = (async () => {
            try {
              await ctx.onSpawn?.(meta);
            } finally {
              if (ctx.signal?.aborted) kill();
            }
          })();
          return spawnRecorded;
        },
      });
    } finally {
      ctx.signal?.removeEventListener("abort", killAfterGrace);
      clearTimeout(killTimer);
      await spawnRecorded.catch(() => undefined);
    }
  };

  const buildArgs = (resumeSessionId: string | null) => {
    const args = [
      ...storeArgs,
      "--no-server",
      "--dangerously-skip-permissions",
      "--output-format",
      "stream-json",
      "--model",
      model,
    ];
    if (resumeSessionId) args.push("--conversation", resumeSessionId);
    if (runDirectory) args.push("--add-dir", runDirectory.root);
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
      renderSkillsNote(runDirectory),
      runtimeNotes,
      heartbeatPrompt,
    ]);
    const args = buildArgs(resumeSessionId);
    if (onMeta) {
      await onMeta({
        adapterType: "antigravity_local",
        command: resolvedCommand,
        cwd,
        commandNotes: [
          "Prompt is passed to Antigravity on stdin.",
          "Conversations are kept in CorpForge's own Antigravity store, so another agy never resumes them.",
          "Added --dangerously-skip-permissions so the unattended run never waits for a prompt.",
          ...(runDirectory?.skillNames.length
            ? [`Prepared ${runDirectory.skillNames.length} skill(s) at ${runDirectory.skillsRoot}.`]
            : []),
          ...(runDirectory?.mcpServerNames.length
            ? [`Added ${runDirectory.mcpServerNames.length} CorpForge run MCP server(s) through the run directory: ${runDirectory.mcpServerNames.join(", ")}.`]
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

    const usageCounter = createAntigravityUsageCounter();
    const forwarder = createEventForwardingLog(onLog, onEvent, usageCounter.push);
    if (ctx.signal?.aborted) return null;
    const proc = await runAgy(args, {
      stdin: prompt,
      timeoutSec,
      graceSec,
      onRuntimeProgress: ctx.onRuntimeProgress,
      onLog: forwarder.log,
    });
    await forwarder.flush();
    return { proc, parsed: parseAntigravityStream(proc.stdout), usage: usageCounter.total() };
  };

  const toResult = (
    { proc, parsed, usage }: NonNullable<Awaited<ReturnType<typeof runAttempt>>>,
    isRetry = false,
  ): AdapterExecutionResult => {
    const failed = proc.exitCode !== 0 || parsed.errorMessage !== null;
    const failureText = `${parsed.errorMessage ?? ""}\n${proc.stderr}`;
    const authRequired = failed && isAntigravityAuthRequiredError(failureText);
    const storeUnsupported = failed && isAntigravityStoreUnsupportedError(proc.stderr);
    const errorCode = proc.errorCode
      ? proc.errorCode
      : storeUnsupported
        ? STORE_UNSUPPORTED_CODE
        : authRequired
          ? AUTH_REQUIRED_CODE
          : failed && !proc.timedOut && isAntigravityNetworkError(parsed.errorMessage ?? proc.stderr)
            ? NETWORK_UNAVAILABLE_CODE
            : null;
    const resolvedSessionId = parsed.sessionId ?? (isRetry ? null : sessionId);
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: proc.timedOut,
      errorMessage: proc.timedOut
        ? `Timed out after ${timeoutSec}s`
        : failed
          ? (storeUnsupported ? `${STORE_UNSUPPORTED_MESSAGE} ${STORE_UNSUPPORTED_HINT}` : "") ||
            (authRequired ? AUTH_REQUIRED_MESSAGE : "") ||
            parsed.errorMessage ||
            firstNonEmptyLine(proc.stderr) ||
            (proc.signal ? `Antigravity was terminated by signal ${proc.signal}` : `Antigravity exited with code ${proc.exitCode ?? -1}`)
          : null,
      errorCode,
      errorFamily: errorCode === NETWORK_UNAVAILABLE_CODE ? "network_unavailable" : null,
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
      provider: "google",
      biller: "google",
      model,
      usage,
      billingType: "subscription",
      usageBasis: "per_run",
      usageComplete: true,
      costUsd: null,
      costStatus: "unpriced",
      resultJson: {
        toolCalls: parsed.toolCalls,
        toolResults: parsed.toolResults,
        ...(failed ? { stderr: proc.stderr } : {}),
      },
      summary: parsed.summary,
    };
  };

  try {
    await ctx.onCancellationReady?.();
    if (ctx.signal?.aborted) return cancelled();
    const signInCheck = await runAgy(buildAntigravityLoginStatusArgs(storeArgs), {
      timeoutSec: SIGN_IN_CHECK_TIMEOUT_SEC,
      graceSec: 5,
      onLog: async () => {},
    });
    if (ctx.signal?.aborted) return cancelled();
    const problem = readAntigravitySignInProblem(signInCheck, sessionLinkError);
    if (problem) {
      return failBeforeRun(problem.code, [problem.message, problem.hint].filter(Boolean).join(" "), signInCheck.exitCode);
    }
    runDirectory = await prepareAntigravityRunDirectory({
      config,
      servers: ctx.runtimeMcp?.getServers() ?? [],
      onLog,
    });

    const initial = await runAttempt(sessionId);
    if (!initial) return cancelled();
    if (ctx.signal?.aborted) return cancelled(toResult(initial));
    if (sessionId && !initial.proc.timedOut && isAntigravitySessionUnrecoverableError(initial.parsed, initial.proc.stderr)) {
      await onLog("stdout", `[corpforge] Antigravity conversation "${sessionId}" is unavailable; retrying with a fresh session.\n`);
      const retry = await runAttempt(null);
      if (!retry) return cancelled();
      return ctx.signal?.aborted ? cancelled(toResult(retry, true)) : toResult(retry, true);
    }
    return toResult(initial);
  } finally {
    try {
      await providerStop.collectBeforeRestore();
    } finally {
      if (runDirectory) await removeAntigravityRunDirectory(runDirectory.root, onLog);
    }
  }
}
