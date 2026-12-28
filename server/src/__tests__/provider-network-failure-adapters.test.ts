import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@corpforge/adapter-utils";

const runProcess = vi.hoisted(() => vi.fn());

vi.mock("@corpforge/adapter-utils/execution-target", async (importOriginal) => ({
  ...await importOriginal<typeof import("@corpforge/adapter-utils/execution-target")>(),
  ensureAdapterExecutionTargetCommandResolvable: async () => {},
  ensureAdapterExecutionTargetRuntimeCommandInstalled: async () => {},
  resolveAdapterExecutionTargetCommandForLogs: async () => "fake-cli",
  runAdapterExecutionTargetProcess: runProcess,
  startAdapterExecutionTargetCorpforgeBridge: async () => null,
}));

vi.mock("@corpforge/adapter-utils/server-utils", async (importOriginal) => ({
  ...await importOriginal<typeof import("@corpforge/adapter-utils/server-utils")>(),
  runChildProcess: runProcess,
}));

import { execute as antigravity } from "@corpforge/adapter-antigravity-local/server";
import { execute as claude } from "@corpforge/adapter-claude-local/server";
import { execute as codex } from "@corpforge/adapter-codex-local/server";
import { execute as cursor } from "@corpforge/adapter-cursor-local/server";
import { execute as gemini } from "@corpforge/adapter-gemini-local/server";
import { execute as grok } from "@corpforge/adapter-grok-local/server";
import { execute as kimi } from "@corpforge/adapter-kimi-local/server";
import { execute as kiro } from "@corpforge/adapter-kiro-local/server";
import { execute as opencode } from "@corpforge/adapter-opencode-local/server";
import { execute as pi } from "@corpforge/adapter-pi-local/server";
import { execute as hermes } from "@corpforge/hermes-corpforge-adapter/server";

type Output = { stdout?: string; stderr?: string };
type Execute = (ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult>;

const jsonl = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");
const agentText = "The integration test logs ECONNREFUSED 127.0.0.1:5432 and fetch failed.";
const databaseRefused = "connect ECONNREFUSED 127.0.0.1:5432";

const adapters: Array<{
  type: string;
  execute: Execute;
  model?: string;
  errorCode: string;
  networkFailure: Output;
  networkStderr?: string;
  otherFailure: Output;
  unclearFailure?: Output;
  toolErrors?: Output[];
}> = [
  {
    type: "claude_local", execute: claude, errorCode: "claude_network_unavailable",
    networkFailure: { stdout: jsonl({
      type: "result", subtype: "success", is_error: true, session_id: "s1",
      result: "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)",
    }) },
    networkStderr: "API Error: Unable to connect to API (ECONNRESET)",
    otherFailure: { stdout: jsonl({
      type: "result", subtype: "error_during_execution", is_error: true, session_id: "s1", result: agentText,
    }) },
  },
  {
    type: "codex_local", execute: codex, errorCode: "codex_network_unavailable",
    networkFailure: { stdout: jsonl(
      { type: "thread.started", thread_id: "t1" },
      { type: "turn.failed", error: { message: "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)" } },
    ) },
    otherFailure: { stdout: jsonl(
      { type: "thread.started", thread_id: "t1" },
      { type: "item.completed", item: { type: "agent_message", text: agentText } },
      { type: "turn.failed", error: { message: "The sandbox rejected the command" } },
    ) },
    unclearFailure: { stdout: jsonl(
      { type: "item.completed", item: { type: "command_execution", aggregated_output: databaseRefused, exit_code: 1 } },
    ) },
  },
  {
    type: "gemini_local", execute: gemini, errorCode: "gemini_network_unavailable",
    networkFailure: { stdout: jsonl({
      type: "result", subtype: "error", session_id: "s1",
      error: "request to https://cloudcode-pa.googleapis.com/v1internal failed, reason: read ECONNRESET",
    }) },
    networkStderr: "_GaxiosError: request to https://oauth2.googleapis.com/token failed, reason: getaddrinfo ENOTFOUND oauth2.googleapis.com",
    unclearFailure: { stdout: jsonl({
      type: "result", status: "error", session_id: "s1", error: { type: "FatalToolExecutionError", message: databaseRefused },
    }) },
    toolErrors: [
      { stderr: "exception TypeError: fetch failed sending request" },
      { stdout: jsonl({
        type: "result", status: "error", session_id: "s1",
        error: { type: "FatalToolExecutionError", message: "exception TypeError: fetch failed sending request" },
      }) },
    ],
    otherFailure: { stdout: jsonl(
      { type: "assistant", message: { content: [{ type: "text", text: `${agentText} EAI_AGAIN` }] } },
      { type: "result", subtype: "error", session_id: "s1", error: "Invalid tool response" },
    ) },
  },
  {
    type: "kimi_local", execute: kimi, errorCode: "kimi_network_unavailable",
    networkFailure: { stderr: "Error: request failed: getaddrinfo ENOTFOUND api.moonshot.cn" },
    networkStderr: "request to https://api.kimi.com/coding/v1/chat/completions failed, reason: read ECONNRESET",
    unclearFailure: { stdout: jsonl({ role: "error", content: databaseRefused }) },
    otherFailure: { stdout: jsonl({ role: "assistant", content: agentText }), stderr: "Error: invalid model name" },
  },
  {
    type: "kiro_local", execute: kiro, errorCode: "kiro_network_unavailable",
    networkFailure: { stdout: jsonl({ type: "runError", data: {
      sessionId: "s1", stage: "prompt", message: "The model request failed", errorType: "ClientNetworkError",
      retryErrorType: "TRANSIENT",
    } }) },
    networkStderr: "error: dispatch failure: error sending request for url (https://q.us-east-1.amazonaws.com/): dns error",
    unclearFailure: { stdout: jsonl({ type: "runError", data: {
      sessionId: "s1", stage: "prompt", message: databaseRefused, errorType: "InternalError",
    } }) },
    toolErrors: [
      { stderr: `dispatch failure: ${databaseRefused}` },
      { stdout: jsonl({ type: "runError", data: {
        sessionId: "s1", stage: "prompt", message: `dispatch failure: ${databaseRefused}`, errorType: "InternalError",
      } }) },
    ],
    otherFailure: { stdout: jsonl(
      { type: "sessionUpdate", data: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: agentText } } } },
      { type: "runError", data: { sessionId: "s1", stage: "prompt", message: "Tool schema rejected", errorType: "ValidationError" } },
    ) },
  },
  {
    type: "antigravity_local", execute: antigravity, errorCode: "antigravity_network_unavailable",
    networkFailure: { stdout: jsonl({ event: "result", result: {
      conversation_id: "c1", status: "ERROR", error: "dial tcp: lookup cloudcode-pa.googleapis.com: no such host",
    } }) },
    networkStderr: 'Post "https://daily-cloudcode-pa.googleapis.com/v1internal": dial tcp 142.250.184.10:443: i/o timeout',
    unclearFailure: { stdout: jsonl({ event: "result", result: {
      conversation_id: "c1", status: "ERROR", error: databaseRefused,
    } }) },
    otherFailure: { stdout: jsonl(
      { event: "step_update", step_update: { conversation_id: "c1", step_index: 1, step_type: "agent_response", text_delta: agentText } },
      { event: "result", result: { conversation_id: "c1", status: "ERROR", error: "invalid model selection" } },
    ) },
  },
  {
    type: "opencode_local", execute: opencode, model: "openai/gpt-5", errorCode: "opencode_network_unavailable",
    networkFailure: { stdout: jsonl({ type: "error", sessionID: "s1", error: {
      type: "provider.transport", message: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
    } }) },
    unclearFailure: { stdout: jsonl({ type: "error", sessionID: "s1", error: { type: "unknown", message: databaseRefused } }) },
    otherFailure: { stdout: jsonl(
      { type: "text", sessionID: "s1", part: { text: agentText } },
      { type: "error", sessionID: "s1", error: { name: "UnknownError", data: { message: "Invalid prompt" } } },
    ) },
  },
  {
    type: "pi_local", execute: pi, model: "google/gemini-3-flash-preview", errorCode: "pi_network_unavailable",
    networkFailure: { stdout: jsonl({ type: "auto_retry_end", success: false, attempt: 3, finalError: "Connection error." }) },
    unclearFailure: { stdout: jsonl({ type: "error", message: databaseRefused }) },
    otherFailure: { stdout: jsonl(
      { type: "turn_end", message: { role: "assistant", content: agentText }, toolResults: [] },
      { type: "auto_retry_end", success: false, attempt: 3, finalError: "Invalid request" },
    ) },
  },
  {
    type: "grok_local", execute: grok, errorCode: "grok_network_unavailable",
    networkFailure: { stdout: jsonl({ type: "error", message: "error sending request for url (https://api.x.ai/v1/responses)" }) },
    networkStderr: "error sending request for url (https://cli-chat-proxy.grok.com/v1/responses): dns error",
    unclearFailure: { stdout: jsonl({ type: "error", message: databaseRefused }) },
    otherFailure: { stdout: jsonl({ type: "text", data: agentText }, { type: "error", message: "Invalid argument" }) },
  },
  {
    type: "cursor", execute: cursor, errorCode: "cursor_network_unavailable",
    networkFailure: { stdout: jsonl({ type: "result", subtype: "error", is_error: true, session_id: "s1", error: "getaddrinfo ENOTFOUND api2.cursor.sh" }) },
    networkStderr: "ConnectError: [unavailable] getaddrinfo ENOTFOUND api2.cursor.sh",
    unclearFailure: { stdout: jsonl({ type: "result", subtype: "error", is_error: true, session_id: "s1", error: databaseRefused }) },
    toolErrors: [
      { stderr: `ConnectError: ${databaseRefused}` },
      { stdout: jsonl({
        type: "result", subtype: "error", is_error: true, session_id: "s1", error: `ConnectError: ${databaseRefused}`,
      }) },
    ],
    otherFailure: { stdout: jsonl(
      { type: "assistant", message: { content: [{ type: "output_text", text: agentText }] } },
      { type: "result", subtype: "error", is_error: true, session_id: "s1", error: "Model rejected the request" },
    ) },
  },
  {
    type: "hermes_local", execute: hermes, errorCode: "hermes_network_unavailable",
    networkFailure: { stderr: "API call failed after 3 retries: Connection error." },
    networkStderr: "ERROR agent.turn_recovery: API call failed after 3 retries. Connection error. | provider=openrouter model=m1 msgs=4 tokens=~900",
    toolErrors: [
      { stderr: "httpx.ConnectError: [Errno 111] Connection refused" },
      { stderr: "httpcore.ConnectError: [Errno 111] Connection refused" },
      { stderr: `Error: database provider failed: ${databaseRefused}` },
      { stderr: `Error: API request failed: ${databaseRefused}` },
      { stderr: `Error: openai proxy failed: ${databaseRefused}` },
      { stderr: `Tool billing failed: API call failed after 3 retries: ${databaseRefused}` },
    ],
    otherFailure: { stdout: agentText, stderr: "Tool postgres failed: connect ECONNREFUSED 127.0.0.1:5432" },
  },
];

describe("provider connection failures reported by the local adapters", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "cf-net-"));
    for (const name of ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "CORPFORGE_HOME"]) {
      vi.stubEnv(name, path.join(root, "home"));
    }
    await fs.mkdir(path.join(root, "home"));
    runProcess.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function run(adapter: (typeof adapters)[number], output: Output) {
    runProcess.mockImplementation(async (_runId: string, ...rest: unknown[]) => {
      const args = rest.find(Array.isArray) as string[];
      const base = { pid: 1, startedAt: new Date().toISOString(), signal: null, timedOut: false, stderr: "" };
      return args.includes("--list-models")
        ? { ...base, exitCode: 0, stdout: "provider  model\ngoogle    gemini-3-flash-preview" }
        : args.includes("login") ? { ...base, exitCode: 0, stdout: "" }
        : { ...base, exitCode: 1, stdout: "", ...output };
    });
    return adapter.execute({
      runId: "run-network",
      agent: { id: "agent-1", companyId: "company-1", name: "Agent", adapterType: adapter.type, adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        engine: "cli", command: process.execPath, cwd: root, corpforgeRuntimeSkills: [], env: { OPENAI_API_KEY: "test-key" },
        ...(adapter.model ? { model: adapter.model } : {}),
      },
      context: {},
      authToken: "token",
      onLog: async () => {},
    });
  }

  it.each(adapters)("$type reports the shared network family", async (adapter) => {
    expect(await run(adapter, adapter.networkFailure)).toMatchObject({
      errorCode: adapter.errorCode, errorFamily: "network_unavailable",
    });
  });

  it("kiro_local reports the network family when its sign-in cannot be refreshed after a host sleep", async () => {
    const adapter = adapters.find((candidate) => candidate.type === "kiro_local")!;
    expect(await run(adapter, { stdout: jsonl({ type: "runError", data: {
      sessionId: "s1", stage: "prompt", errorType: "InternalError",
      message: "Auth refresh callback failed: Internal error: auth refresh failed: error sending request for url (https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken) (code -32000)",
    } }) })).toMatchObject({ errorCode: "kiro_network_unavailable", errorFamily: "network_unavailable" });
  });

  it.each(adapters)("$type ignores network words written by the agent or its tools", async (adapter) => {
    const result = await run(adapter, adapter.otherFailure);
    expect(result.errorFamily ?? null).toBeNull();
    expect(result.errorCode ?? null).not.toBe(adapter.errorCode);
  });

  it.each(adapters)("$type keeps a stderr error of unclear origin as an ordinary failure", async (adapter) => {
    const result = await run(adapter, { stderr: databaseRefused });
    expect(result.exitCode).toBe(1);
    expect(result.errorFamily ?? null).toBeNull();
    expect(result.errorCode ?? null).not.toBe(adapter.errorCode);
  });

  it.each(adapters.filter((adapter) => adapter.networkStderr))("$type recognizes its provider on stderr", async (adapter) => {
    expect(await run(adapter, { stderr: adapter.networkStderr })).toMatchObject({
      errorCode: adapter.errorCode, errorFamily: "network_unavailable",
    });
  });

  it.each(adapters.filter((adapter) => adapter.unclearFailure))("$type does not trust a structured error of unclear origin", async (adapter) => {
    const result = await run(adapter, adapter.unclearFailure!);
    expect(result.errorFamily ?? null).not.toBe("network_unavailable");
    expect(result.errorCode ?? null).not.toBe(adapter.errorCode);
  });

  it.each(adapters.flatMap((adapter) => (adapter.toolErrors ?? []).map((output) => ({
    adapter, output, type: adapter.type, text: output.stderr ?? output.stdout,
  }))))("$type does not take a generic phrase for its provider: $text", async ({ adapter, output }) => {
    const result = await run(adapter, output);
    expect(result.exitCode).toBe(1);
    expect(result.errorFamily ?? null).toBeNull();
    expect(result.errorCode ?? null).not.toBe(adapter.errorCode);
  });

  it.each([
    "API call failed after 3 retries: Connection error.",
    "❌ API failed after 3 retries — Connection error.",
    "Error: request to https://openrouter.ai/api/v1/chat/completions failed: connection refused",
  ])("hermes_local recognizes its provider failure: %s", async (stderr) => {
    const hermesAdapter = adapters.find((adapter) => adapter.type === "hermes_local")!;
    expect(await run(hermesAdapter, { stderr })).toMatchObject({
      errorCode: "hermes_network_unavailable", errorFamily: "network_unavailable",
    });
  });
});
