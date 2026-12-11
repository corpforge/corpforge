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
import { DEFAULT_KIRO_LOCAL_MODEL } from "../index.js";
import { resolveKiroCommand } from "./command.js";
import { isKiroAuthRequiredError, parseKiroStream } from "./parse.js";
import { firstNonEmptyLine } from "./utils.js";

const AUTH_HINT = "Run `kiro-cli login` on the CorpForge host, or set KIRO_API_KEY in the adapter env.";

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
      code: "kiro_remote_unsupported",
      level: "error",
      message: "Kiro CLI only runs in the local environment.",
    });
    return finish();
  }

  const cwd = resolveAdapterExecutionTargetCwd(target, asString(config.cwd, ""), process.cwd());
  const runId = `kiro-envtest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    await ensureAdapterExecutionTargetDirectory(runId, target, cwd, { cwd, env: {}, createIfMissing: true });
    checks.push({ code: "kiro_cwd_valid", level: "info", message: `Working directory is valid: ${cwd}` });
  } catch (err) {
    checks.push({
      code: "kiro_cwd_invalid",
      level: "error",
      message: err instanceof Error ? err.message : "Invalid working directory",
      detail: cwd,
    });
    return finish();
  }

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parseObject(config.env))) {
    if (typeof value === "string") env[key] = value;
  }
  const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
  const command = await resolveKiroCommand(config, runtimeEnv);
  try {
    await ensureAdapterExecutionTargetCommandResolvable(command, target, cwd, runtimeEnv);
    checks.push({ code: "kiro_command_resolvable", level: "info", message: `Command is executable: ${command}` });
  } catch (err) {
    checks.push({
      code: "kiro_command_unresolvable",
      level: "error",
      message: err instanceof Error ? err.message : "Command is not executable",
      detail: command,
      hint: "Install Kiro CLI (https://kiro.dev/cli) or set `command` to its full path.",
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

  if (env.KIRO_API_KEY?.trim() || process.env.KIRO_API_KEY?.trim()) {
    checks.push({ code: "kiro_api_key_detected", level: "info", message: "KIRO_API_KEY is set." });
  } else {
    const whoami = await run(["whoami"], 20);
    if (!whoami.timedOut && whoami.exitCode === 0) {
      checks.push({ code: "kiro_auth_detected", level: "info", message: "Kiro CLI is logged in." });
    } else {
      checks.push({ code: "kiro_auth_missing", level: "warn", message: "Kiro CLI is not logged in.", hint: AUTH_HINT });
      return finish();
    }
  }

  // The probe spends a very small amount of credits.
  const model = asString(config.model, "").trim() || DEFAULT_KIRO_LOCAL_MODEL;
  const probe = await run(
    ["chat", "--agent-engine", "v3", "--no-interactive", "--trust-workspace", "--output-format", "stream-json", "--model", model],
    Math.max(1, asNumber(config.helloProbeTimeoutSec, 60)),
    HELLO_PROBE_PROMPT,
  );
  const parsed = parseKiroStream(probe.stdout);
  const failureText = parsed.errorMessage || firstNonEmptyLine(probe.stderr);
  if (probe.timedOut) {
    checks.push({ code: "kiro_hello_probe_timed_out", level: "warn", message: "Kiro hello probe timed out." });
  } else if (probe.exitCode === 0 && !parsed.errorMessage) {
    const passed = /\bhello\b/i.test(parsed.summary);
    checks.push({
      code: passed ? "kiro_hello_probe_passed" : "kiro_hello_probe_unexpected_output",
      level: passed ? "info" : "warn",
      message: passed ? "Kiro hello probe succeeded." : "Kiro probe ran but did not return `hello` as expected.",
      ...(parsed.summary ? { detail: clip(parsed.summary) } : {}),
    });
  } else {
    const authRequired = isKiroAuthRequiredError(`${parsed.errorMessage ?? ""}\n${probe.stderr}`);
    checks.push({
      code: authRequired ? "kiro_hello_probe_auth_required" : "kiro_hello_probe_failed",
      level: authRequired ? "warn" : "error",
      message: authRequired ? "Kiro CLI is installed, but authentication is not ready." : "Kiro hello probe failed.",
      ...(failureText ? { detail: clip(failureText) } : {}),
      ...(authRequired ? { hint: AUTH_HINT } : {}),
    });
  }
  return finish();
}
