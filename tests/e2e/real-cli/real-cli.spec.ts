import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";

// Issue #63: prove that CorpForge launches the real `claude`, `codex`,
// `kiro-cli` and `opencode` CLIs and that each one finishes an assigned task. Nothing here is
// faked: the agent is verified with the adapter's own hello probe and the task
// is closed by the model following the shipped `corpforge` skill.
//
// CORPFORGE_REAL_CLI_ADAPTERS selects adapters (comma list). The default is
// opencode and kiro, which cost the maintainers nothing. Claude and Codex spend
// a real account's quota, so they run only when the list names them.
// A selected adapter fails, not skips, when its CLI or account is missing.

type AdapterKey = "claude" | "codex" | "kiro" | "antigravity" | "opencode";

type AdapterSpec = {
  key: AdapterKey;
  adapterType: string;
  command: string;
  /** Agent config for this adapter, or throws naming the missing account. */
  adapterConfig(binary: string): Record<string, unknown>;
  /** Install locations the adapter itself checks when the CLI is not on PATH. */
  fallbackPaths?: string[];
};

function nonEmpty(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function findOnPath(command: string): string | null {
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
    : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const extension of ["", ...extensions]) {
      const candidate = path.join(dir, command + extension);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function listOpenCodeModels(): string[] {
  // OpenCode 2.x lists models through a private server; 1.x has no such flag.
  for (const args of [["models", "--standalone"], ["models"]]) {
    try {
      // An npm install on Windows is a .cmd shim, which needs a shell.
      const output = execFileSync("opencode", args, {
        encoding: "utf8", timeout: 90_000, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32",
      });
      const models = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^[^\s/]+\/\S+$/.test(line));
      if (models.length > 0) return models;
    } catch {
      // Try the next form.
    }
  }
  return [];
}

/** A free OpenCode Zen model: these need no account and their ids rotate. */
function pickFreeOpenCodeModel(): string {
  const configured = process.env.CORPFORGE_REAL_CLI_OPENCODE_MODEL;
  if (nonEmpty(configured)) return configured.trim();
  const models = listOpenCodeModels();
  const preferred = "opencode/big-pickle";
  if (models.includes(preferred)) return preferred;
  const free = models.find((model) => model.startsWith("opencode/") && model.endsWith("-free"));
  if (free) return free;
  throw new Error(
    `No free OpenCode Zen model found in \`opencode models\` (${models.length} models listed). ` +
      "Set CORPFORGE_REAL_CLI_OPENCODE_MODEL to a provider/model id.",
  );
}

const ADAPTERS: AdapterSpec[] = [
  {
    key: "claude",
    adapterType: "claude_local",
    command: "claude",
    adapterConfig() {
      // Claude runs on a Claude subscription only. An API key would outrank
      // the subscription token, so refuse to run with one in the environment.
      if (nonEmpty(process.env.ANTHROPIC_API_KEY)) {
        throw new Error("Claude real-CLI tests run on a subscription only: unset ANTHROPIC_API_KEY.");
      }
      const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
      const env: Record<string, string> = {};
      if (nonEmpty(token)) {
        env.CLAUDE_CODE_OAUTH_TOKEN = token;
      } else if (process.env.CORPFORGE_REAL_CLI_USE_LOCAL_LOGIN !== "1") {
        throw new Error(
          "Claude needs a subscription token: run `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN, " +
            "or set CORPFORGE_REAL_CLI_USE_LOCAL_LOGIN=1 to use this machine's existing `claude` login.",
        );
      }
      return {
        engine: "cli",
        model: process.env.CORPFORGE_REAL_CLI_CLAUDE_MODEL?.trim() || "claude-haiku-4-5",
        env,
      };
    },
  },
  {
    key: "codex",
    adapterType: "codex_local",
    command: "codex",
    adapterConfig() {
      const env: Record<string, string> = {};
      const apiKey = process.env.OPENAI_API_KEY;
      const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
      if (nonEmpty(apiKey)) {
        env.OPENAI_API_KEY = apiKey;
      } else if (!existsSync(path.join(codexHome, "auth.json"))) {
        throw new Error(
          `Codex needs an account: sign in with \`codex login\` (writes ${path.join(codexHome, "auth.json")}) ` +
            "or set OPENAI_API_KEY.",
        );
      }
      const model = process.env.CORPFORGE_REAL_CLI_CODEX_MODEL?.trim();
      return { engine: "cli", ...(model ? { model } : {}), env };
    },
  },
  {
    key: "kiro",
    adapterType: "kiro_local",
    command: "kiro-cli",
    fallbackPaths: process.platform === "win32" && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, "Kiro-Cli", "kiro-cli.exe")]
      : [],
    adapterConfig(binary) {
      // Kiro spends credits even on its free plan, so it is local and opt-in.
      const env: Record<string, string> = {};
      const apiKey = process.env.KIRO_API_KEY;
      if (nonEmpty(apiKey)) {
        env.KIRO_API_KEY = apiKey;
      } else {
        let loggedIn = false;
        try {
          execFileSync(binary, ["whoami"], { timeout: 30_000, stdio: "ignore" });
          loggedIn = true;
        } catch {
          loggedIn = false;
        }
        if (!loggedIn) throw new Error("Kiro needs an account: run `kiro-cli login` or set KIRO_API_KEY.");
      }
      const model = process.env.CORPFORGE_REAL_CLI_KIRO_MODEL?.trim();
      return { ...(model ? { model } : {}), env };
    },
  },
  {
    key: "antigravity",
    adapterType: "antigravity_local",
    command: "agy",
    fallbackPaths: process.platform === "win32" && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")]
      : [],
    adapterConfig(binary) {
      try {
        execFileSync(binary, ["login", "--status"], {
          timeout: 30_000, stdio: "ignore", env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
        });
      } catch {
        throw new Error("Antigravity needs an account: run `agy login`.");
      }
      return { model: process.env.CORPFORGE_REAL_CLI_ANTIGRAVITY_MODEL?.trim() || "gemini-4-hydrogen-low" };
    },
  },
  {
    key: "opencode",
    adapterType: "opencode_local",
    command: "opencode",
    adapterConfig() {
      return { model: pickFreeOpenCodeModel() };
    },
  },
];

// Free for the maintainers: opencode needs no account and Kiro's free plan
// covers a check. A default adapter with no CLI or login is skipped; a named
// one fails.
const DEFAULT_ADAPTERS = "opencode,kiro";
const explicitSelection = Boolean(process.env.CORPFORGE_REAL_CLI_ADAPTERS?.trim());
const selected = new Set(
  (process.env.CORPFORGE_REAL_CLI_ADAPTERS?.trim() || DEFAULT_ADAPTERS)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);

async function json(response: APIResponse) {
  expect(response.ok(), `${response.url()} -> ${response.status()} ${await response.text()}`).toBe(true);
  return response.json();
}

async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs: number,
  describe: (value: T) => Promise<string>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > deadline) throw new Error(await describe(value));
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    value = await read();
  }
  return value;
}

async function runSummary(request: APIRequestContext, companyId: string) {
  const runs = await json(await request.get(`/api/companies/${companyId}/heartbeat-runs`));
  const list: Array<Record<string, unknown>> = Array.isArray(runs) ? runs : runs.runs ?? [];
  return JSON.stringify(
    list.map((run) => ({ id: run.id, status: run.status, errorCode: run.errorCode, error: run.error })),
  );
}

/** The adapter's own environment checks, with every configured secret value removed. */
async function environmentChecks(
  request: APIRequestContext,
  companyId: string,
  adapterType: string,
  adapterConfig: Record<string, unknown>,
) {
  const response = await request.post(`/api/companies/${companyId}/adapters/${adapterType}/test-environment`, {
    data: { adapterConfig, runner: "legacy" },
  });
  let text = response.ok()
    ? JSON.stringify(((await response.json()).checks ?? []).map((check: Record<string, unknown>) => ({
      code: check.code, level: check.level, message: check.message, hint: check.hint, detail: check.detail,
    })), null, 1)
    : `${response.status()} ${await response.text()}`;
  const env = (adapterConfig.env ?? {}) as Record<string, string>;
  for (const value of Object.values(env)) {
    if (typeof value === "string" && value.length >= 8) text = text.split(value).join("[redacted]");
  }
  return text;
}

for (const adapter of ADAPTERS) {
  test(`${adapter.key}: the real CLI verifies its agent and finishes an assigned task`, async ({ request }) => {
    test.skip(
      !selected.has(adapter.key),
      `${adapter.key} spends account quota and is off by default: set CORPFORGE_REAL_CLI_ADAPTERS=${adapter.key} to run it`,
    );
    // A default adapter this machine cannot run is skipped, not failed.
    function unavailable(reason: string): never {
      if (!explicitSelection) test.skip(true, `${reason} (${adapter.key} is a default; name it to make this fail)`);
      throw new Error(reason);
    }

    const binary = findOnPath(adapter.command) ?? adapter.fallbackPaths?.find((candidate) => existsSync(candidate)) ?? null;
    if (!binary) unavailable(`\`${adapter.command}\` is not on PATH. Install the real CLI first.`);
    let adapterConfig: Record<string, unknown>;
    try {
      adapterConfig = adapter.adapterConfig(binary!);
    } catch (error) {
      unavailable(error instanceof Error ? error.message : String(error));
    }
    test.info().annotations.push({ type: "cli", description: binary });
    if (typeof adapterConfig.model === "string") {
      test.info().annotations.push({ type: "model", description: adapterConfig.model });
    }

    const cwd = mkdtempSync(path.join(os.tmpdir(), `corpforge-real-cli-${adapter.key}-`));
    const company = await json(await request.post("/api/companies", {
      data: { name: `Real CLI ${adapter.key} ${Date.now()}` },
    }));
    try {
      // runner "legacy" keeps the local adapter, so the installed CLI runs
      // instead of the copy CorpForge Runner bundles.
      const created = await json(await request.post(`/api/companies/${company.id}/agents`, {
        data: {
          name: `Real ${adapter.key}`,
          role: "engineer",
          adapterType: adapter.adapterType,
          runner: "legacy",
          adapterConfig: { ...adapterConfig, cwd },
          runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
        },
      }));
      expect(created.adapterType).toBe(adapter.adapterType);

      // `ready` means the adapter's hello probe reached the provider.
      await waitFor(
        async () => json(await request.get(`/api/agents/${created.id}`)),
        (agent) => agent.lifecycleState === "ready",
        5 * 60_000,
        async (agent) =>
          `Agent never became ready: state=${agent.lifecycleState} error=${agent.lifecycleError ?? "none"}\n` +
          `Adapter checks: ${await environmentChecks(request, company.id, adapter.adapterType, { ...adapterConfig, cwd })}`,
      );

      const marker = `REAL-CLI-${randomUUID().slice(0, 8)}`;
      const issue = await json(await request.post(`/api/companies/${company.id}/issues`, {
        data: {
          title: `Real CLI check ${marker}`,
          description:
            `This is an automated check. Do not change any files. ` +
            `Add one comment to this task whose text is exactly ${marker}, ` +
            `then set this task's status to done. Nothing else is needed.`,
          status: "todo",
          assigneeAgentId: created.id,
        },
      }));

      const finished = await waitFor(
        async () => json(await request.get(`/api/issues/${issue.id}`)),
        (current) => {
          // A blocked or cancelled task will not finish on its own: report now.
          if (current.status === "blocked" || current.status === "cancelled") return true;
          return current.status === "done";
        },
        15 * 60_000,
        async (current) =>
          `Task never reached done: status=${current.status} runs=${await runSummary(request, company.id)}`,
      );
      expect(finished.status, `Task ended ${finished.status}: runs=${await runSummary(request, company.id)}`)
        .toBe("done");
      expect(finished.assigneeAgentId).toBe(created.id);

      const comments = await json(await request.get(`/api/issues/${issue.id}/comments`));
      const list: Array<{ body?: string; authorAgentId?: string | null }> = Array.isArray(comments)
        ? comments
        : comments.comments ?? [];
      expect(
        list.some((comment) => comment.authorAgentId === created.id && comment.body?.includes(marker)),
        `No comment from the agent contains ${marker}`,
      ).toBe(true);

      // The agent closes the task mid-run; wait for that run to end cleanly.
      const runs = await waitFor(
        () => runSummary(request, company.id),
        (summary) => summary.includes('"status":"succeeded"') && !/"status":"(queued|running)"/.test(summary),
        5 * 60_000,
        async (summary) => `The agent's run never finished cleanly: ${summary}`,
      );
      expect(runs, "No run of the agent failed").not.toMatch(/"status":"(failed|timed_out)"/);
    } finally {
      try {
        await request.patch(`/api/companies/${company.id}`, { data: { status: "archived" } });
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  });
}
