import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@corpforge/adapter-utils";
import { createClaudeAcpExecutor } from "../acp.js";
import {
  startFakeAnthropicApi,
  type FakeModelRequest,
  type FakeModelStep,
} from "./fake-anthropic-api.js";

const cleanups: Array<() => Promise<unknown>> = [];

export async function cleanupBackgroundCommandRuns() {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

const slash = (value: string) => value.replaceAll("\\", "/");

export async function setupBackgroundCommandRun(
  respond: (request: FakeModelRequest, index: number) => FakeModelStep,
  config: Record<string, unknown> = {},
  env: Record<string, string> = {},
) {
  for (const key of [
    "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "ANTHROPIC_MODEL",
    "BASH_MAX_TIMEOUT_MS", "BASH_DEFAULT_TIMEOUT_MS",
  ]) vi.stubEnv(key, undefined);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cf-bg-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const api = await startFakeAnthropicApi(respond);
  cleanups.push(api.close);
  const workspace = path.join(root, "ws");
  const claudeConfig = path.join(root, "cfg");
  await Promise.all([workspace, claudeConfig].map((dir) => fs.mkdir(dir)));
  const beatFile = path.join(root, "beats");
  const beatScript = path.join(root, "beat.cjs");
  await fs.writeFile(beatScript, [
    "const fs = require('node:fs');",
    "const [file, seconds] = process.argv.slice(2);",
    "let n = 0;",
    "const beat = () => { n += 1; fs.appendFileSync(file, 'beat ' + n + '\\n'); console.log('progress ' + n); };",
    "beat();",
    "setInterval(beat, 200);",
    "setTimeout(() => { console.log('finished-marker'); process.exit(0); }, Number(seconds) * 1000);",
  ].join("\n"));
  const command = (seconds: number) =>
    `"${slash(process.execPath)}" "${slash(beatScript)}" "${slash(beatFile)}" ${seconds}`;
  const execute = createClaudeAcpExecutor({ resolveClaudeExecutable: async () => null });
  const logs: string[] = [];
  const run = (overrides: Partial<AdapterExecutionContext> = {}): Promise<AdapterExecutionResult> => execute({
    runId: "background-run",
    agent: { id: "background-agent", companyId: "background-company" },
    runtime: {},
    config: {
      mode: "persistent",
      cwd: workspace,
      stateDir: path.join(root, "state"),
      graceSec: 20,
      model: "claude-sonnet-5-5",
      ...config,
      env: {
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: "fake-key",
        CLAUDE_CONFIG_DIR: claudeConfig,
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ...env,
      },
    },
    context: {},
    onLog: async (_stream: string, text: string) => { logs.push(text); },
    onMeta: async () => {},
    ...overrides,
  } as never);
  const beats = async () => (await fs.readFile(beatFile, "utf8").catch(() => "")).split("\n").length;
  const expectCommandDead = async () => {
    const before = await beats();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await beats()).toBe(before);
  };
  return { api, run, logs, command, beats, expectCommandDead };
}

export const background = (command: string, extra: Record<string, unknown> = {}): FakeModelStep => ({
  tool: "Bash",
  input: { command, description: "Run the checks", run_in_background: true, ...extra },
});
