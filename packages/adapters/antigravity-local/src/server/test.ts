import type {
  AdapterEnvironmentCheck,
  AdapterEnvironmentTestContext,
  AdapterEnvironmentTestResult,
} from "@corpforge/adapter-utils";
import {
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetDirectory,
  resolveAdapterExecutionTargetCwd,
  runAdapterExecutionTargetProcess,
} from "@corpforge/adapter-utils/execution-target";
import {
  asNumber,
  asString,
  ensurePathInEnv,
  HELLO_PROBE_PROMPT,
  parseObject,
} from "@corpforge/adapter-utils/server-utils";
import { DEFAULT_ANTIGRAVITY_LOCAL_MODEL } from "../index.js";
import {
  ANTIGRAVITY_DEFAULT_ENV,
  isSupportedAntigravityVersion,
  MIN_ANTIGRAVITY_VERSION,
  parseAntigravityVersion,
  resolveAntigravityCommand,
} from "./command.js";
import {
  EXTRA_ARGS_UNSUPPORTED_CODE,
  findSharedStoreOption,
  readAntigravityExtraArgs,
  sharedStoreOptionMessage,
} from "./extra-args.js";
import { isAntigravityAuthRequiredError, parseAntigravityStream } from "./parse.js";
import { AUTH_REQUIRED_CODE, readAntigravitySignInProblem, SIGN_IN_CHECK_TIMEOUT_SEC, SIGN_IN_HINT } from "./sign-in.js";
import {
  buildAntigravityLoginStatusArgs,
  isAntigravityStoreUnsupportedError,
  prepareAntigravityStore,
  STORE_UNSUPPORTED_CODE,
  STORE_UNSUPPORTED_HINT,
  STORE_UNSUPPORTED_MESSAGE,
} from "./store.js";
import { firstNonEmptyLine } from "./utils.js";

function summarizeStatus(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult["status"] {
  if (checks.some((check) => check.level === "error")) return "fail";
  if (checks.some((check) => check.level === "warn")) return "warn";
  return "pass";
}

function clip(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 240 ? `${clean.slice(0, 239)}…` : clean;
}

export async function testEnvironment(
  ctx: AdapterEnvironmentTestContext,
): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const finish = (): AdapterEnvironmentTestResult => ({
    adapterType: ctx.adapterType,
    status: summarizeStatus(checks),
    checks,
    testedAt: new Date().toISOString(),
  });
  const config = parseObject(ctx.config);
  const target = ctx.executionTarget ?? null;
  if (target?.kind === "remote") {
    checks.push({
      code: "antigravity_remote_unsupported",
      level: "error",
      message: "Antigravity CLI only runs in the local environment.",
    });
    return finish();
  }

  const cwd = resolveAdapterExecutionTargetCwd(target, asString(config.cwd, ""), process.cwd());
  const runId = `antigravity-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    await ensureAdapterExecutionTargetDirectory(runId, target, cwd, { cwd, env: {}, createIfMissing: true });
    checks.push({ code: "antigravity_cwd_valid", level: "info", message: `Working directory is valid: ${cwd}` });
  } catch (err) {
    checks.push({
      code: "antigravity_cwd_invalid",
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
    return finish();
  }

  const sharedStoreOption = findSharedStoreOption(readAntigravityExtraArgs(config));
  if (sharedStoreOption) {
    checks.push({
      code: EXTRA_ARGS_UNSUPPORTED_CODE,
      level: "error",
      message: sharedStoreOptionMessage(sharedStoreOption),
    });
    return finish();
  }

  const env: Record<string, string> = { ...ANTIGRAVITY_DEFAULT_ENV };
  for (const [key, value] of Object.entries(parseObject(config.env))) {
    if (typeof value === "string") env[key] = value;
  }
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  const command = await resolveAntigravityCommand(config, runtimeEnv);
  try {
    await ensureAdapterExecutionTargetCommandResolvable(command, target, cwd, runtimeEnv);
    checks.push({ code: "antigravity_command_resolvable", level: "info", message: `Command is executable: ${command}` });
  } catch (err) {
    checks.push({
      code: "antigravity_command_unresolvable",
      level: "error",
      message: err instanceof Error ? err.message : "Command is not executable",
      detail: command,
      hint: "Install Antigravity CLI (https://antigravity.google/docs/cli) or set `command` to its full path.",
    });
    return finish();
  }

  const run = (args: string[], timeoutSec: number, stdin?: string) =>
    runAdapterExecutionTargetProcess(runId, target, command, args, {
      cwd,
      env,
      stdin,
      timeoutSec,
      graceSec: 5,
      onLog: async () => {},
    });

  const versionRun = await run(["--version"], 20);
  const version = versionRun.exitCode === 0 ? parseAntigravityVersion(versionRun.stdout) : null;
  if (!version) {
    checks.push({
      code: "antigravity_version_unreadable",
      level: "error",
      message: "Antigravity CLI did not start.",
      detail: clip(firstNonEmptyLine(versionRun.stderr) || `agy --version exited with code ${versionRun.exitCode ?? -1}`),
      hint: "Run `agy --version` on the CorpForge host. If it fails there too, reinstall Antigravity CLI.",
    });
    return finish();
  }
  const supportedVersion = isSupportedAntigravityVersion(version);
  checks.push(
    supportedVersion
      ? { code: "antigravity_version_supported", level: "info", message: `Antigravity CLI ${version}` }
      : {
          code: "antigravity_version_outdated",
          level: "warn",
          message: `Antigravity CLI ${version} is older than ${MIN_ANTIGRAVITY_VERSION}. Older versions can use the CorpForge run directory as the main workspace.`,
          hint: "Run `agy update` on the CorpForge host.",
        },
  );

  if (!supportedVersion) return finish();

  const { args: storeArgs, sessionLinkError } = await prepareAntigravityStore(runtimeEnv);
  const problem = readAntigravitySignInProblem(
    await run(buildAntigravityLoginStatusArgs(storeArgs), SIGN_IN_CHECK_TIMEOUT_SEC),
    sessionLinkError,
  );
  if (problem) {
    const signedOut = problem.code === AUTH_REQUIRED_CODE;
    checks.push({
      code: signedOut ? "antigravity_auth_missing" : problem.code,
      level: signedOut ? "warn" : "error",
      message: clip(problem.message),
      hint: problem.hint,
    });
    return finish();
  }
  checks.push({ code: "antigravity_auth_detected", level: "info", message: "Antigravity CLI is signed in." });

  const model = asString(config.model, "").trim() || DEFAULT_ANTIGRAVITY_LOCAL_MODEL;
  const probe = await run(
    [...storeArgs, "--no-server", "--output-format", "stream-json", "--model", model],
    Math.max(1, asNumber(config.helloProbeTimeoutSec, 90)),
    HELLO_PROBE_PROMPT,
  );
  const parsed = parseAntigravityStream(probe.stdout);
  const failureText = parsed.errorMessage || firstNonEmptyLine(probe.stderr);
  if (probe.timedOut) {
    checks.push({ code: "antigravity_hello_probe_timed_out", level: "warn", message: "Antigravity hello probe timed out." });
  } else if (probe.exitCode === 0 && !parsed.errorMessage) {
    const passed = /\bhello\b/i.test(parsed.summary);
    checks.push({
      code: passed ? "antigravity_hello_probe_passed" : "antigravity_hello_probe_unexpected_output",
      level: passed ? "info" : "warn",
      message: passed ? "Antigravity hello probe succeeded." : "Antigravity probe ran but did not return `hello` as expected.",
      ...(parsed.summary ? { detail: clip(parsed.summary) } : {}),
    });
  } else if (isAntigravityStoreUnsupportedError(probe.stderr)) {
    checks.push({
      code: STORE_UNSUPPORTED_CODE,
      level: "error",
      message: STORE_UNSUPPORTED_MESSAGE,
      hint: STORE_UNSUPPORTED_HINT,
    });
  } else {
    const authRequired = isAntigravityAuthRequiredError(`${parsed.errorMessage ?? ""}\n${probe.stderr}`);
    checks.push({
      code: authRequired ? "antigravity_hello_probe_auth_required" : "antigravity_hello_probe_failed",
      level: authRequired ? "warn" : "error",
      message: authRequired ? "Antigravity CLI is installed, but authentication is not ready." : "Antigravity hello probe failed.",
      ...(failureText ? { detail: clip(failureText) } : {}),
      ...(authRequired ? { hint: SIGN_IN_HINT } : {}),
    });
  }
  return finish();
}
