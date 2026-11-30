import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AdapterModel, AdapterModelDiscoveryContext } from "@paperclipai/adapter-utils";
import {
  collectDiagnosticEnvironmentSecrets,
  redactDiagnosticText,
  REDACTED_COMMAND_TEXT_VALUE,
} from "@paperclipai/adapter-utils/command-redaction";
import {
  asString,
  ensureCommandResolvable,
  ensurePathInEnv,
  MAX_CAPTURE_BYTES,
  runChildProcess,
} from "@paperclipai/adapter-utils/server-utils";
import { isValidOpenCodeModelId } from "../index.js";
import { detectOpenCodeCliVersion, openCodeCliUsesBackgroundService } from "./cli-version.js";

const MODELS_CACHE_TTL_MS = 60_000;
const MODELS_DISCOVERY_TIMEOUT_MS = 20_000;
// `opencode models` is a lightweight metadata call, but on a shared ollama
// daemon it can queue behind an in-flight `opencode run` generation on the
// same host and either time out or fail with an opaque error. Retry a few
// times with backoff before surfacing a hard failure (SAG-6326/SAG-6336).
const MODELS_DISCOVERY_RETRY_DELAYS_MS = [2_000, 4_000];
const MODELS_ERROR_DETAIL_MAX_CHARS = 500;
const CREDENTIAL_ENV_NAME = /key|token|secret|passw|passphrase|credential|auth|cookie/i;
// Shorter values ("1", "eu") would erase ordinary words from the message.
const MIN_REDACTED_CREDENTIAL_CHARS = 3;
const MIN_REDACTED_SETTING_CHARS = 8;
// CLI output can quote the user's configuration anywhere, even in its first line,
// so an error shown in the UI is rebuilt from the shapes below (OpenCode 1.18) and
// anything else gets a generic message. Config paths end where the CLI adds detail.
const CONFIG_SOURCE = String.raw`(?:OPENCODE_CONFIG_CONTENT|.+?\.(?:jsonc?|md))`;
const JSONC_HEADLINE = new RegExp(`^Error: Config file at ${CONFIG_SOURCE} is not valid JSON\\(C\\):$`);
const INVALID_CONFIG_HEADLINE = new RegExp(`^(Error: Configuration is invalid at ${CONFIG_SOURCE})(?::\\s(.*))?$`);
const PARSE_ERROR_LINE =
  /^(?:InvalidSymbol|InvalidNumberFormat|PropertyNameExpected|ValueExpected|ColonExpected|CommaExpected|CloseBraceExpected|CloseBracketExpected|EndOfFileExpected|InvalidCommentToken|UnexpectedEndOfComment|UnexpectedEndOfString|UnexpectedEndOfNumber|InvalidUnicode|InvalidEscapeCharacter|InvalidCharacter) at line \d+, column \d+$/;
const KEY_PATH = String.raw`([A-Za-z_$][\w$.\-[\]]*)`;
// The path counts only right after the end of the rejected value; a key with
// spaces would otherwise be cut into something that looks like a path.
const INVALID_VALUE_PATH = new RegExp(
  String.raw`^↳ Expected .*, got (?:.*["\]}]|true|false|null|undefined|-?\d[\d.eE+-]*) ${KEY_PATH}$`,
);
// Markdown frontmatter errors name the key on a line of its own.
const FRONTMATTER_KEY_LINE = /^at \["([A-Za-z_$][\w$.-]*)"\]$/;
const MISSING_KEY_LINE = new RegExp(String.raw`^↳ (Missing|Unexpected) key ${KEY_PATH}$`);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveOpenCodeCommand(input: unknown): string {
  const envOverride =
    typeof process.env.PAPERCLIP_OPENCODE_COMMAND === "string" &&
    process.env.PAPERCLIP_OPENCODE_COMMAND.trim().length > 0
      ? process.env.PAPERCLIP_OPENCODE_COMMAND.trim()
      : "opencode";
  return asString(input, envOverride);
}

// `models: null` marks a refresh that found nothing: not served, but newer.
const discoveryCache = new Map<
  string,
  { sequence: number; expiresAt: number; models: AdapterModel[] | null }
>();
let discoverySequence = 0;
const VOLATILE_ENV_KEY_PREFIXES = ["PAPERCLIP_", "npm_", "NPM_"] as const;
const VOLATILE_ENV_KEY_EXACT = new Set([
  "PWD",
  "OLDPWD",
  "SHLVL",
  "_",
  "TERM_SESSION_ID",
  "HOME",
]);

export function requireOpenCodeModelId(input: unknown): string {
  const model = asString(input, "").trim();
  if (!isValidOpenCodeModelId(model)) {
    throw new Error(
      "OpenCode requires `adapterConfig.model` in provider/model format.",
    );
  }
  return model;
}

function dedupeModels(models: AdapterModel[]): AdapterModel[] {
  const seen = new Set<string>();
  const deduped: AdapterModel[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push({ id, label: model.label.trim() || id });
  }
  return deduped;
}

function sortModels(models: AdapterModel[]): AdapterModel[] {
  return [...models].sort((a, b) =>
    a.id.localeCompare(b.id, "en", { numeric: true, sensitivity: "base" }),
  );
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

class OpenCodeModelsError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string,
    readonly stdout: string,
  ) {
    super(message);
  }
}

export function parseOpenCodeModelsOutput(stdout: string): AdapterModel[] {
  const parsed: AdapterModel[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const firstToken = line.split(/\s+/)[0]?.trim() ?? "";
    if (!firstToken.includes("/")) continue;
    const provider = firstToken.slice(0, firstToken.indexOf("/")).trim();
    const model = firstToken.slice(firstToken.indexOf("/") + 1).trim();
    if (!provider || !model) continue;
    parsed.push({ id: `${provider}/${model}`, label: `${provider}/${model}` });
  }
  return dedupeModels(parsed);
}

function normalizeEnv(input: unknown): Record<string, string> {
  const envInput =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(envInput)) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

function isVolatileEnvKey(key: string): boolean {
  if (VOLATILE_ENV_KEY_EXACT.has(key)) return true;
  return VOLATILE_ENV_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function discoveryCacheKey(
  command: string,
  cwd: string,
  env: Record<string, string>,
  standalone = false,
) {
  const envKey = Object.entries(env)
    .filter(([key]) => !isVolatileEnvKey(key))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${hashValue(value)}`)
    .join("\n");
  return `${command}\n${cwd}\n${standalone ? "standalone" : "default"}\n${envKey}`;
}

function pruneExpiredDiscoveryCache(now: number) {
  for (const [key, value] of discoveryCache.entries()) {
    if (value.expiresAt <= now) discoveryCache.delete(key);
  }
}

export async function discoverOpenCodeModels(
  input: {
    command?: unknown;
    cwd?: unknown;
    env?: unknown;
    refresh?: boolean;
    /** OpenCode 2.x: list with a private server so the run's config is honored. */
    standalone?: boolean;
  } = {},
): Promise<AdapterModel[]> {
  const command = resolveOpenCodeCommand(input.command);
  const cwd = asString(input.cwd, process.cwd());
  const env = normalizeEnv(input.env);
  // Ensure HOME points to the actual running user's home directory.
  // When the server is started via `runuser -u <user>`, HOME may still
  // reflect the parent process (e.g. /root), causing OpenCode to miss
  // provider auth credentials stored under the target user's home.
  let resolvedHome: string | undefined;
  try {
    resolvedHome = os.userInfo().homedir || undefined;
  } catch {
    // os.userInfo() throws a SystemError when the current UID has no
    // /etc/passwd entry (e.g. `docker run --user 1234` with a minimal
    // image). Fall back to process.env.HOME.
  }
  // Prevent OpenCode from writing an opencode.json into the working directory.
  const runtimeEnv = normalizeEnv(
    ensurePathInEnv({
      ...process.env,
      ...env,
      ...(resolvedHome ? { HOME: resolvedHome } : {}),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    }),
  );

  const maxAttempts = MODELS_DISCOVERY_RETRY_DELAYS_MS.length + 1;
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await runChildProcess(
      `opencode-models-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      command,
      ["models", ...(input.refresh ? ["--refresh"] : []), ...(input.standalone ? ["--standalone"] : [])],
      {
        cwd,
        env: runtimeEnv,
        timeoutSec: MODELS_DISCOVERY_TIMEOUT_MS / 1000,
        graceSec: 3,
        onLog: async () => {},
      },
    );

    if (result.timedOut) {
      lastError = new Error(
        `\`opencode models\` timed out after ${MODELS_DISCOVERY_TIMEOUT_MS / 1000}s.`,
      );
    } else if ((result.exitCode ?? 1) !== 0) {
      const detail =
        firstNonEmptyLine(result.stderr) || firstNonEmptyLine(result.stdout);
      lastError = new OpenCodeModelsError(
        detail
          ? `\`opencode models\` failed: ${detail}`
          : "`opencode models` failed.",
        result.exitCode,
        result.stderr,
        result.stdout,
      );
    } else {
      return sortModels(parseOpenCodeModelsOutput(result.stdout));
    }

    const delayMs = MODELS_DISCOVERY_RETRY_DELAYS_MS[attempt - 1];
    if (delayMs === undefined) break;
    await sleep(delayMs);
  }

  throw lastError ?? new Error("`opencode models` failed.");
}

export async function discoverOpenCodeModelsCached(
  input: {
    command?: unknown;
    cwd?: unknown;
    env?: unknown;
    standalone?: boolean;
  } = {},
): Promise<AdapterModel[]> {
  const command = resolveOpenCodeCommand(input.command);
  const cwd = asString(input.cwd, process.cwd());
  const env = normalizeEnv(input.env);
  const standalone = input.standalone === true;
  const key = discoveryCacheKey(command, cwd, env, standalone);
  const now = Date.now();
  pruneExpiredDiscoveryCache(now);
  const cached = discoveryCache.get(key);
  if (cached?.models && cached.expiresAt > now) return cached.models;

  const sequence = ++discoverySequence;
  const models = await discoverOpenCodeModels({ command, cwd, env, standalone });
  cacheModels(key, sequence, models);
  return models;
}

// A listing that started earlier must not replace the result of a newer one,
// such as a slow list that finishes after a refresh.
function cacheModels(key: string, sequence: number, models: AdapterModel[] | null) {
  if ((discoveryCache.get(key)?.sequence ?? 0) > sequence) return;
  discoveryCache.set(key, { sequence, expiresAt: Date.now() + MODELS_CACHE_TTL_MS, models });
}

async function refreshOpenCodeModelsCached(input: {
  command?: unknown;
  cwd?: unknown;
  env?: unknown;
  standalone?: boolean;
}): Promise<AdapterModel[]> {
  const command = resolveOpenCodeCommand(input.command);
  const cwd = asString(input.cwd, process.cwd());
  const env = normalizeEnv(input.env);
  const standalone = input.standalone === true;
  // OpenCode 1.18.17 uses `models --refresh` only to update its on-disk
  // models.dev cache. Its stdout is a confirmation message, not the refreshed
  // catalog, so enumerate once more after the refresh under the exact same
  // command/cwd/env before deciding whether the configured model exists.
  // OpenCode 2.x (2.3.0) rejects `--refresh` as an unrecognized flag. There,
  // refreshing means listing again with a private server, past our own cache.
  if (!standalone) {
    await discoverOpenCodeModels({ command, cwd, env, refresh: true });
  }
  // Taken after `--refresh`: a list that started during it may hold the old catalog.
  const sequence = ++discoverySequence;
  const models = await discoverOpenCodeModels({ command, cwd, env, standalone });
  // An empty answer drops the old catalog without being served in its place, so a
  // run still checks a missing model against a new listing.
  cacheModels(discoveryCacheKey(command, cwd, env, standalone), sequence, models.length > 0 ? models : null);
  return models;
}

export function isTruthyEnvFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

export async function ensureOpenCodeModelConfiguredAndAvailable(input: {
  model?: unknown;
  command?: unknown;
  cwd?: unknown;
  env?: unknown;
  standalone?: boolean;
}): Promise<AdapterModel[]> {
  const model = requireOpenCodeModelId(input.model);

  // When the caller opts into OPENCODE_ALLOW_ALL_MODELS, OpenCode accepts any
  // provider/model at run time (e.g. gateway-routed models that never appear in
  // `opencode models` output). Honour that by skipping the availability probe;
  // we still enforce the provider/model format above and do not second-guess
  // the configured model. Prefer the explicit run env, then the process env.
  const env = normalizeEnv(input.env);
  if (
    isTruthyEnvFlag(
      env.OPENCODE_ALLOW_ALL_MODELS ?? process.env.OPENCODE_ALLOW_ALL_MODELS,
    )
  ) {
    return [{ id: model, label: model }];
  }

  let models: AdapterModel[];
  try {
    models = await discoverOpenCodeModelsCached({
      command: input.command,
      cwd: input.cwd,
      env: input.env,
      standalone: input.standalone,
    });
  } catch (err) {
    // The availability probe is a best-effort pre-flight guard, not a gate. If
    // `opencode models` itself cannot run — a transient CLI error, a timeout, a
    // provider hiccup — do NOT abort the run. The real invocation is
    // authoritative, so a probe that can't execute must never be fatal.
    // (Previously this threw and crashed runs mid-flight, discarding the agent's
    // completed work and its terminal disposition, which then reopened the issue.)
    console.warn(
      `[opencode-local] Model availability probe could not run for "${model}" (${
        err instanceof Error ? err.message : String(err)
      }); proceeding with the configured model.`,
    );
    return [{ id: model, label: model }];
  }

  if (models.length === 0) {
    // The probe ran but returned nothing (e.g. a transient provider-auth blip).
    // Same reasoning as above: warn, don't block the run.
    console.warn(
      `[opencode-local] \`opencode models\` returned no models; proceeding with the configured model "${model}".`,
    );
    return [{ id: model, label: model }];
  }

  if (!models.some((entry) => entry.id === model)) {
    // `opencode models` reads a persistent models.dev cache. Long-lived runner
    // hosts can therefore report a stale non-empty catalog even while the
    // configured provider serves the model. Refresh once before treating a
    // cached miss as authoritative; a successful refresh that still omits the
    // model retains the strict availability rejection below.
    try {
      const refreshedModels = await refreshOpenCodeModelsCached({
        command: input.command,
        cwd: input.cwd,
        env: input.env,
        standalone: input.standalone,
      });
      if (refreshedModels.some((entry) => entry.id === model)) {
        return refreshedModels;
      }
      if (refreshedModels.length > 0) models = refreshedModels;
    } catch (err) {
      console.warn(
        `[opencode-local] Model availability refresh failed for "${model}" (${
          err instanceof Error ? err.message : String(err)
        }); preserving the cached availability rejection.`,
      );
    }

    const sample = models
      .slice(0, 12)
      .map((entry) => entry.id)
      .join(", ");
    throw new Error(
      `Configured OpenCode model is unavailable: ${model}. Available models: ${sample}${models.length > 12 ? ", ..." : ""}`,
    );
  }

  return models;
}

function isPrivateEnvValue(name: string, value: string): boolean {
  if (CREDENTIAL_ENV_NAME.test(name)) return value.length >= MIN_REDACTED_CREDENTIAL_CHARS;
  // Paths say which file failed.
  return value.length >= MIN_REDACTED_SETTING_CHARS && !path.isAbsolute(value);
}

function errorSecretValues(agentEnv: Record<string, string>): string[] {
  const configured = Object.entries(agentEnv).filter(([name, value]) => process.env[name] !== value);
  const hostSecrets = new Set(collectDiagnosticEnvironmentSecrets({ ...process.env }, [], { hostProcess: true }));
  const host = Object.entries(normalizeEnv(process.env)).filter(([, value]) => hostSecrets.has(value));
  const values = [...configured, ...host]
    .filter(([name, value]) => isPrivateEnvValue(name, value.trim()))
    // The CLI can print a value as it is, trimmed, or escaped as JSON.
    .flatMap(([, value]) => [value, value.trim(), JSON.stringify(value).slice(1, -1)]);
  // Longest first, so a value containing another is replaced whole.
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

function redactErrorText(text: string, agentEnv: Record<string, string>): string {
  // Exact values first: a pattern that masks part of one would hide the rest from this.
  let redacted = text;
  for (const secret of errorSecretValues(agentEnv)) {
    redacted = redacted.split(secret).join(REDACTED_COMMAND_TEXT_VALUE);
  }
  return redactDiagnosticText(redacted);
}

// The recognized part of a CLI error, or null.
function configErrorDetail(output: string): string | null {
  // Cut output lost its start, so any line may be a piece of a quoted file.
  if (output.length >= MAX_CAPTURE_BYTES) return null;
  const lines = stripVTControlCharacters(output)
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim());
  for (const [index, line] of lines.entries()) {
    const rest = lines.slice(index + 1);
    if (JSONC_HEADLINE.test(line)) {
      return [line, ...new Set(rest.filter((next) => PARSE_ERROR_LINE.test(next)))].join(" ");
    }
    const invalid = INVALID_CONFIG_HEADLINE.exec(line);
    if (!invalid) continue;
    const [, headline, reason = ""] = invalid;
    const explanations = new Set<string>();
    for (const next of rest) {
      const missing = MISSING_KEY_LINE.exec(next);
      const key = FRONTMATTER_KEY_LINE.exec(next)?.[1] ?? INVALID_VALUE_PATH.exec(next)?.[1];
      if (missing) explanations.add(`↳ ${missing[1]} key ${missing[2]}`);
      else if (key) explanations.add(`↳ Invalid value at ${key}`);
      else if (next.startsWith("↳ Expected ")) explanations.add("↳ Invalid value");
    }
    const note = reason.startsWith("bad file reference:") ? ["(bad file reference)"] : [];
    return [headline, ...note, ...explanations].join(" ");
  }
  return null;
}

// Spawn and timeout messages that come from Paperclip itself.
const KNOWN_LAUNCH_ERROR =
  /^(?:`opencode models` timed out |Failed to start command |Command not found in PATH: |Command is not executable: )/;

// Windows starts a `.cmd` through the shell, so a missing command only shows up as
// an exit code there. Returns Paperclip's own message for it.
async function unresolvedCommandMessage(input: { command?: unknown; cwd?: unknown; env?: unknown }) {
  const env = normalizeEnv(ensurePathInEnv({ ...process.env, ...normalizeEnv(input.env) }));
  return ensureCommandResolvable(resolveOpenCodeCommand(input.command), asString(input.cwd, process.cwd()), env).then(
    () => null,
    (err: Error) => err.message,
  );
}

// The message of a failed listing that is safe and useful to show in the UI.
async function selectorDiscoveryError(
  err: unknown,
  input: { command?: unknown; cwd?: unknown; env?: unknown },
): Promise<Error> {
  let message = "`opencode models` failed.";
  if (err instanceof OpenCodeModelsError) {
    const detail = configErrorDetail(err.stderr) ?? configErrorDetail(err.stdout);
    message = detail
      ? `\`opencode models\` failed: ${detail}`
      : (await unresolvedCommandMessage(input)) ??
        `\`opencode models\` failed with exit code ${err.exitCode ?? "unknown"}. Test the agent's environment for details.`;
  } else if (err instanceof Error && KNOWN_LAUNCH_ERROR.test(err.message)) {
    // A spawn failure from runChildProcess appends the whole PATH, noise in the UI.
    message = err.message.replace(/\s*Verify adapter command[\s\S]*$/, "").trim();
  }
  const agentEnv = normalizeEnv(input.env);
  const redacted = redactErrorText(message, agentEnv);
  return new Error(
    redacted.length > MODELS_ERROR_DETAIL_MAX_CHARS
      ? `${redacted.slice(0, MODELS_ERROR_DETAIL_MAX_CHARS - 3)}...`
      : redacted,
  );
}

// A run creates a missing working directory, but listing models must not write to
// disk. Project config is disabled, so the directory only matters to resolve a
// relative command; otherwise list from the server's directory.
async function selectorCwd(command: string, configured: unknown): Promise<string | undefined> {
  const cwd = asString(configured, "");
  if (!cwd) return undefined;
  const relativeCommand = /[\\/]/.test(command) && !path.isAbsolute(command);
  if (relativeCommand || !path.isAbsolute(cwd)) return cwd;
  const missing = await stat(cwd).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === "ENOENT",
  );
  return missing ? undefined : cwd;
}

// The selector follows the same CLI flavor rules as execute(): OpenCode 2.x
// only honors the run's config when it lists with --standalone.
async function selectorDiscoveryInput(config: Record<string, unknown>) {
  const command = resolveOpenCodeCommand(config.command);
  const input = { command: config.command, cwd: await selectorCwd(command, config.cwd), env: config.env };
  const version = await detectOpenCodeCliVersion({
    command,
    cwd: asString(input.cwd, process.cwd()),
    env: normalizeEnv(ensurePathInEnv({ ...process.env, ...normalizeEnv(input.env) })),
  });
  return { ...input, standalone: openCodeCliUsesBackgroundService(version) };
}

/**
 * Without a context (e.g. a new agent that has no config yet) discovery uses the
 * server defaults and failures yield an empty list so callers can fall back to
 * the static model. With the agent's context, discovery runs with the agent's
 * command/cwd/env and a failure is thrown so it can be shown to the user.
 */
export async function listOpenCodeModels(
  context?: AdapterModelDiscoveryContext,
): Promise<AdapterModel[]> {
  if (context) {
    const input = await selectorDiscoveryInput(context.config);
    return discoverOpenCodeModelsCached(input).catch(async (err) => {
      throw await selectorDiscoveryError(err, input);
    });
  }
  try {
    return await discoverOpenCodeModelsCached(await selectorDiscoveryInput({}));
  } catch {
    return [];
  }
}

export async function refreshOpenCodeModels(
  context?: AdapterModelDiscoveryContext,
): Promise<AdapterModel[]> {
  if (context) {
    const input = await selectorDiscoveryInput(context.config);
    return refreshOpenCodeModelsCached(input).catch(async (err) => {
      throw await selectorDiscoveryError(err, input);
    });
  }
  try {
    return await refreshOpenCodeModelsCached(await selectorDiscoveryInput({}));
  } catch {
    return [];
  }
}

export function resetOpenCodeModelsCacheForTests() {
  discoveryCache.clear();
}
