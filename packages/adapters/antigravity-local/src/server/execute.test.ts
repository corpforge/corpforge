import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@corpforge/adapter-utils";

const runProcessMock = vi.hoisted(() => vi.fn());
const loginStatusMock = vi.hoisted(() => vi.fn());

vi.mock("@corpforge/adapter-utils/execution-target", () => ({
  adapterExecutionTargetIsRemote: (target: { kind?: string } | null) => target?.kind === "remote",
  ensureAdapterExecutionTargetCommandResolvable: async () => {},
  ensureAdapterExecutionTargetDirectory: async () => {},
  readAdapterExecutionTarget: ({ executionTarget }: { executionTarget?: unknown }) => executionTarget ?? null,
  resolveAdapterExecutionTargetCommandForLogs: async () => "agy",
  resolveAdapterExecutionTargetCwd: (_target: unknown, configured: string, fallback: string) => configured || fallback,
  runAdapterExecutionTargetProcess: (...call: unknown[]) =>
    ((call[3] as string[]).includes("login") ? loginStatusMock : runProcessMock)(...call),
}));

import { isSupportedAntigravityVersion, parseAntigravityModelList, resolveAntigravityCommand } from "./command.js";
import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";

type RunOptions = {
  env: Record<string, string>;
  stdin: string;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
};

let root = "";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "corpforge-antigravity-local-"));
  vi.stubEnv("USERPROFILE", root);
  vi.stubEnv("HOME", root);
  runProcessMock.mockReset();
  loginStatusMock.mockReset().mockResolvedValue(proc("Signed in as user (Google OAuth)."));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

function makeContext(
  config: Record<string, unknown> = {},
  overrides: Partial<AdapterExecutionContext> = {},
): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Agy Agent", adapterType: "antigravity_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "agy", cwd: root, corpforgeRuntimeSkills: [], ...config },
    context: {},
    onLog: async () => {},
    ...overrides,
  };
}

const proc = (stdout: string, overrides: Record<string, unknown> = {}) => ({
  exitCode: 0, signal: null, timedOut: false, stderr: "", stdout, ...overrides,
});

const successOutput = [
  JSON.stringify({ event: "init", conversation_id: "c-new", init: { model: "m" } }),
  JSON.stringify({ event: "step_update", step_update: { conversation_id: "c-new", step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "done", usage: { input_tokens: 100, output_tokens: 7, thinking_tokens: 3, cache_read_tokens: 40 } } }),
  JSON.stringify({ event: "result", result: { conversation_id: "c-new", status: "SUCCESS", response: "done", usage: { input_tokens: 900, output_tokens: 70, cache_read_tokens: 400 } } }),
].join("\n");

async function succeed(_id: unknown, _target: unknown, _command: unknown, _args: unknown, options: RunOptions) {
  await options.onLog("stdout", successOutput);
  return proc(successOutput);
}

const failure = (error: string, stderr = "") =>
  proc(JSON.stringify({ event: "result", result: { conversation_id: "", status: "ERROR", error } }), { exitCode: 1, stderr });

const addedDirectory = (args: string[]) => args[args.indexOf("--add-dir") + 1]!;

const runtimeMcp = {
  getServers: () => [
    { name: "Obsidian", url: "http://127.0.0.1:3100/mcp/gateways/gw_1", token: "secret-one", connectionId: "c1-x" },
    { name: "Obsidian", url: "http://127.0.0.1:3100/mcp/gateways/gw_2", token: "secret-two", connectionId: "c2-x" },
  ],
};

const OWN_STORE = "--app_data_dir=corpforge-antigravity";
const UNSUPPORTED_STORE = "flags provided but not defined: -app_data_dir\nUsage of agy.exe:\n  --add-dir";

async function writeUserSettings(home: string): Promise<string> {
  const settings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
  await fs.mkdir(path.dirname(settings), { recursive: true });
  await fs.writeFile(settings, "{}");
  return settings;
}

const savedSession = {
  runtime: { sessionId: "c-old", sessionParams: { sessionId: "c-old" }, sessionDisplayId: null, taskKey: null },
};

describe("antigravity execute", () => {
  it("runs headless with the prompt on stdin and records the run's tokens without a price", async () => {
    runProcessMock.mockImplementation(succeed);

    const result = await execute(makeContext({ model: "gemini-4-hydrogen-low" }));

    const [, , command, args, options] = runProcessMock.mock.calls[0]!;
    expect(command).toBe("agy");
    expect(args).toEqual([
      OWN_STORE, "--no-server", "--dangerously-skip-permissions", "--output-format", "stream-json", "--model", "gemini-4-hydrogen-low",
    ]);
    expect(options.stdin.length).toBeGreaterThan(0);
    expect(options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(result).toMatchObject({
      exitCode: 0,
      errorMessage: null,
      summary: "done",
      sessionId: "c-new",
      sessionParams: { sessionId: "c-new", cwd: root },
      usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7 },
      usageBasis: "per_run",
      costUsd: null,
      costStatus: "unpriced",
    });
  });

  it("resumes the saved conversation", async () => {
    runProcessMock.mockImplementation(succeed);
    await execute(makeContext({}, savedSession));
    const args: string[] = runProcessMock.mock.calls[0]![3];
    expect(args.slice(args.indexOf("--conversation"))).toEqual(["--conversation", "c-old"]);
  });

  it("retries with a fresh conversation when the saved one is gone", async () => {
    runProcessMock
      .mockResolvedValueOnce(failure('conversation "c-old" not found'))
      .mockImplementationOnce(succeed);

    const result = await execute(makeContext({}, savedSession));

    expect(runProcessMock).toHaveBeenCalledTimes(2);
    expect(runProcessMock.mock.calls[1]![3]).not.toContain("--conversation");
    for (const call of runProcessMock.mock.calls) expect(call[3]).toContain(OWN_STORE);
    expect(result).toMatchObject({ sessionId: "c-new", errorMessage: null });
  });

  it("keeps the user's settings when it uses its own conversation store", async () => {
    const settings = await writeUserSettings(root);
    runProcessMock.mockImplementation(succeed);
    await execute(makeContext());
    const args: string[] = runProcessMock.mock.calls[0]![3];
    expect(args).toContain(OWN_STORE);
    expect(args[args.indexOf("--settings") + 1]).toBe(settings);
  });

  it("reads the settings from the home directory configured for the agent", async () => {
    const home = path.join(root, "agent-home");
    const settings = await writeUserSettings(home);
    runProcessMock.mockImplementation(succeed);
    await execute(makeContext({ env: { HOME: home, USERPROFILE: home } }));
    const args: string[] = runProcessMock.mock.calls[0]![3];
    expect(args[args.indexOf("--settings") + 1]).toBe(settings);
  });

  it("fails without using the shared store when agy does not accept a separate one", async () => {
    runProcessMock.mockResolvedValue(proc("", { exitCode: 2, stderr: UNSUPPORTED_STORE }));
    const result = await execute(makeContext({}, savedSession));
    expect(runProcessMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 2, errorCode: "antigravity_store_unsupported" });
    expect(result.errorMessage).toContain("--app_data_dir");
    expect(result.errorMessage).toContain("agy update");
  });

  it("does not retry other failures", async () => {
    runProcessMock.mockResolvedValue(failure("invalid model selection"));
    const result = await execute(makeContext({}, savedSession));
    expect(runProcessMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 1, errorMessage: "invalid model selection", errorCode: null });
  });

  it("does not start agy without a session, because agy would open a sign-in window", async () => {
    loginStatusMock.mockResolvedValue(proc("", { exitCode: 1, stderr: "Error: not signed in; run 'agy login' to sign in" }));
    const result = await execute(makeContext({}, savedSession));
    expect(loginStatusMock.mock.calls[0]![3]).toEqual([OWN_STORE, "--no-server", "login", "--status"]);
    expect(runProcessMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ exitCode: 1, errorCode: "antigravity_auth_required", sessionId: "c-old" });
    expect(result.errorMessage).toContain("agy login");
  });

  it.each([
    ["times out", { exitCode: null, signal: "SIGTERM", timedOut: true }, "antigravity_sign_in_check_failed", "did not answer"],
    ["ends by a signal", { exitCode: null, signal: "SIGKILL" }, "antigravity_sign_in_check_failed", "SIGKILL"],
    ["fails without an explanation", { exitCode: 1 }, "antigravity_sign_in_check_failed", "code 1"],
    ["fails for an unknown reason", { exitCode: 1, stderr: "Error: keyring is locked" }, "antigravity_sign_in_check_failed", "keyring is locked"],
    ["does not accept the store option", { exitCode: 2, stderr: UNSUPPORTED_STORE }, "antigravity_store_unsupported", "agy update"],
  ])("does not start the run when the sign-in check %s", async (_name, outcome, errorCode, text) => {
    loginStatusMock.mockResolvedValue(proc("", outcome));
    runProcessMock.mockImplementation(succeed);
    const result = await execute(makeContext({}, savedSession));
    expect(runProcessMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ errorCode, sessionId: "c-old" });
    expect(result.errorFamily ?? null).toBeNull();
    expect(result.errorMessage).toContain(text);
    expect(result.errorMessage).not.toContain("agy login`");
  });

  it.each([
    'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": proxyconnect tcp: dial tcp 127.0.0.1:9: connectex: No connection could be made because the target machine actively refused it.',
    'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host',
    'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": net/http: TLS handshake timeout',
  ])("keeps the automatic retry when the sign-in check has no network: %s", async (stderr) => {
    loginStatusMock.mockResolvedValue(proc("", { exitCode: 1, stderr }));
    const result = await execute(makeContext({}, savedSession));
    expect(runProcessMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      errorCode: "antigravity_network_unavailable", errorFamily: "network_unavailable", errorMessage: stderr, sessionId: "c-old",
    });
  });

  it.each([
    [["--app_data_dir=other"], "--app_data_dir"],
    [["-app_data_dir=other"], "--app_data_dir"],
    [["--app_data_dir", "other"], "--app_data_dir"],
    [["-app_data_dir", "other"], "--app_data_dir"],
    [["--gemini_dir=/tmp/x"], "--gemini_dir"],
    [["-gemini_dir", "/tmp/x"], "--gemini_dir"],
    [["--server"], "--server"],
    [["-server=true"], "--server"],
    [["--no-server=false"], "--no-server=false"],
    [["-no-server=0"], "--no-server=false"],
    [["--no-server", "false"], "--no-server=false"],
  ])("refuses %j before it starts agy", async (options, name) => {
    for (const key of ["extraArgs", "args"]) {
      const config = { [key]: ["--effort", "low", ...options] };
      const result = await execute(makeContext(config, savedSession));
      expect(result).toMatchObject({ errorCode: "antigravity_extra_args_unsupported", sessionId: "c-old" });
      expect(result.errorMessage).toContain(`\`${name}\``);
      expect(result.errorMessage).toContain("extra arguments");
      const tested = await testEnvironment({ companyId: "company-1", adapterType: "antigravity_local", config: { command: "agy", cwd: root, ...config } });
      expect(tested.status).toBe("fail");
      expect(tested.checks.at(-1)).toMatchObject({ code: "antigravity_extra_args_unsupported", level: "error" });
      expect(tested.checks.at(-1)?.message).toContain(`\`${name}\``);
    }
    expect(loginStatusMock).not.toHaveBeenCalled();
    expect(runProcessMock).not.toHaveBeenCalled();
  });

  it("still accepts other extra arguments", async () => {
    runProcessMock.mockImplementation(succeed);
    const extraArgs = ["--settings", "mine.json", "--no-server", "--no-server=true", "--effort=low"];
    expect(await execute(makeContext({ extraArgs }))).toMatchObject({ errorMessage: null });
    expect(runProcessMock.mock.calls[0]![3].slice(-extraArgs.length)).toEqual(extraArgs);
  });

  describe("when the user's session cannot be linked", () => {
    beforeEach(async () => {
      const store = path.join(root, ".gemini", "antigravity-cli");
      await fs.mkdir(store, { recursive: true });
      await fs.writeFile(path.join(store, "antigravity-oauth-token-unified"), "");
      vi.spyOn(fs, "symlink").mockRejectedValue(Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" }));
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it("runs when agy has a session anyway", async () => {
      runProcessMock.mockImplementation(succeed);
      expect(await execute(makeContext())).toMatchObject({ exitCode: 0, errorMessage: null });
    });

    it("explains the link failure when agy has no session", async () => {
      loginStatusMock.mockResolvedValue(proc("", { exitCode: 1, stderr: "Error: not signed in; run 'agy login' to sign in" }));
      const result = await execute(makeContext({}, savedSession));
      expect(runProcessMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ errorCode: "antigravity_session_link_failed", sessionId: "c-old" });
      expect(result.errorMessage).toContain("EPERM");
      expect(result.errorMessage).toContain("symbolic links");
      expect(result.errorMessage).not.toContain("agy login");
    });
  });

  describe("cancellation around the sign-in check", () => {
    const acknowledged = {
      errorCode: "cancelled", sessionId: "c-old", resultJson: { executionCancellation: { state: "acknowledged" } },
    };

    it("does not check the sign-in of a run that was already stopped", async () => {
      const controller = new AbortController();
      const result = await execute(makeContext({}, {
        ...savedSession, signal: controller.signal, onCancellationReady: async () => { controller.abort(); },
      }));
      expect(result).toMatchObject(acknowledged);
      expect(loginStatusMock).not.toHaveBeenCalled();
      expect(runProcessMock).not.toHaveBeenCalled();
    });

    it.each([
      ["was killed", { exitCode: null, signal: "SIGTERM" }],
      ["was killed on Windows", { exitCode: 1 }],
      ["ended well", {}],
    ])("does not start the run when it is stopped during the check and the check %s", async (_name, outcome) => {
      const controller = new AbortController();
      const onProviderStopped = vi.fn(async () => {});
      loginStatusMock.mockImplementation(async (...call: unknown[]) => {
        (call[4] as { onProcessStopped?: () => void }).onProcessStopped?.();
        controller.abort();
        return proc("", outcome);
      });
      const result = await execute(makeContext({}, { ...savedSession, signal: controller.signal, onProviderStopped }));
      expect(result).toMatchObject(acknowledged);
      expect(runProcessMock).not.toHaveBeenCalled();
      expect(onProviderStopped).toHaveBeenCalledTimes(1);
    });

    it("does not start the run when it is stopped after the check", async () => {
      const controller = new AbortController();
      const result = await execute(makeContext({}, {
        ...savedSession, signal: controller.signal, onMeta: async () => { controller.abort(); },
      }));
      expect(result).toMatchObject(acknowledged);
      expect(runProcessMock).not.toHaveBeenCalled();
    });

    it("confirms the stop of the run and keeps its conversation", async () => {
      const controller = new AbortController();
      runProcessMock.mockImplementation(async () => {
        controller.abort();
        return proc(successOutput, { exitCode: null, signal: "SIGTERM" });
      });
      const result = await execute(makeContext({}, { signal: controller.signal }));
      expect(result).toMatchObject({ ...acknowledged, sessionId: "c-new" });
    });

    it("records the check first, the run last, and one provider stop at the end", async () => {
      const events: string[] = [];
      const spawn = (pid: number, output: string) => async (...call: unknown[]) => {
        const options = call[4] as { onSpawn?: (meta: unknown) => Promise<void>; onProcessStopped?: () => void };
        void options.onSpawn?.({ pid, processGroupId: null, startedAt: "" });
        options.onProcessStopped?.();
        events.push(`closed ${pid}`);
        return proc(output);
      };
      loginStatusMock.mockImplementation(spawn(1, ""));
      runProcessMock.mockImplementation(spawn(2, successOutput));
      await execute(makeContext({}, {
        onSpawn: async ({ pid }) => {
          await new Promise((resolve) => setTimeout(resolve, pid === 1 ? 50 : 0));
          events.push(`recorded ${pid}`);
        },
        onProviderStopped: async () => { events.push("provider stopped"); },
      }));
      expect(events).toEqual(["closed 1", "recorded 1", "closed 2", "recorded 2", "provider stopped"]);
    });
  });

  it("says how to sign in when there is no session", async () => {
    runProcessMock.mockResolvedValue(failure("authentication failed or timed out", "Authentication required. Please visit the URL to log in:"));
    const result = await execute(makeContext());
    expect(result.errorCode).toBe("antigravity_auth_required");
    expect(result.errorMessage).toContain("agy login");
  });

  it("gives the run its skills and connection tools and then removes them", async () => {
    const source = path.join(root, "source-skill");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "SKILL.md"), "# demo");
    let directory = "";
    let mcpConfig = "";
    runProcessMock.mockImplementation(async (id, target, command, args: string[], options: RunOptions) => {
      directory = addedDirectory(args);
      await fs.access(path.join(directory, ".agents", "skills", "demo", "SKILL.md"));
      mcpConfig = await fs.readFile(path.join(directory, ".agents", "mcp_config.json"), "utf8");
      return succeed(id, target, command, args, options);
    });

    await execute(makeContext({
      corpforgeRuntimeSkills: [{ key: "demo", runtimeName: "demo", source }],
      corpforgeSkillSync: { desiredSkills: ["demo"] },
    }, { runtimeMcp }));

    expect(JSON.parse(mcpConfig)).toEqual({
      mcpServers: {
        obsidian: { serverUrl: "http://127.0.0.1:3100/mcp/gateways/gw_1", headers: { Authorization: "Bearer secret-one", "X-Corpforge-Tool-Name-Max-Length": "51" } },
        obsidian_2: { serverUrl: "http://127.0.0.1:3100/mcp/gateways/gw_2", headers: { Authorization: "Bearer secret-two", "X-Corpforge-Tool-Name-Max-Length": "49" } },
      },
    });
    expect(directory.startsWith(root)).toBe(false);
    await expect(fs.access(directory)).rejects.toThrow();
  });

  it("asks for tool names that fit the limit agy puts on the server and tool names together", async () => {
    let servers: Record<string, { headers: Record<string, string> }> = {};
    runProcessMock.mockImplementation(async (id, target, command, args: string[], options: RunOptions) => {
      const config = await fs.readFile(path.join(addedDirectory(args), ".agents", "mcp_config.json"), "utf8");
      servers = JSON.parse(config).mcpServers;
      return succeed(id, target, command, args, options);
    });
    const longName = `Company knowledge base ${"x".repeat(60)}`;

    await execute(makeContext({}, {
      runtimeMcp: {
        getServers: () => ["corpforge-assigned", longName, longName].map((name, index) => ({
          name, url: "http://127.0.0.1:3100/mcp/gateways/gw", token: "secret", connectionId: `c${index}`,
        })),
      },
    }));

    const limits = Object.entries(servers).map(([name, server]) => [name, Number(server.headers["X-Corpforge-Tool-Name-Max-Length"])] as const);
    expect(limits).toHaveLength(3);
    expect(limits[0]).toEqual(["corpforge-assigned", 41]);
    for (const [name, limit] of limits) {
      expect(name).toMatch(/^[a-z0-9_-]+$/);
      expect(name.length + limit).toBe(59);
      expect(limit).toBeGreaterThanOrEqual(24);
    }
  });

  it("keeps connection tokens out of the arguments, prompt, environment, logs and run metadata", async () => {
    runProcessMock.mockImplementation(succeed);
    const metas: unknown[] = [];
    const logs: string[] = [];

    const result = await execute(makeContext({}, {
      runtimeMcp,
      onMeta: async (meta) => { metas.push(meta); },
      onLog: async (_stream, chunk) => { logs.push(chunk); },
    }));

    const [, , , args, options] = runProcessMock.mock.calls[0]!;
    expect(args).toContain("--add-dir");
    expect(metas).toHaveLength(1);
    for (const value of [args, options.stdin, options.env, metas, logs, result]) {
      expect(JSON.stringify(value)).not.toMatch(/secret-(one|two)/);
    }
  });

  it.each([
    ["the process cannot start", async () => { throw new Error("spawn failed"); }],
    ["the run fails", async () => failure("quota exceeded")],
    ["the run times out", async () => proc("", { exitCode: null, signal: "SIGTERM", timedOut: true })],
  ])("removes the run directory when %s", async (_name, outcome) => {
    let directory = "";
    runProcessMock.mockImplementation(async (_id, _target, _command, args: string[]) => {
      directory = addedDirectory(args);
      await fs.access(path.join(directory, ".agents", "mcp_config.json"));
      return outcome();
    });
    await execute(makeContext({}, { runtimeMcp })).catch(() => undefined);
    expect(directory).not.toBe("");
    await expect(fs.access(directory)).rejects.toThrow();
  });

  it("refuses a remote execution target", async () => {
    const result = await execute(makeContext({}, { executionTarget: { kind: "remote" } as never }));
    expect(result.errorCode).toBe("adapter_engine_unavailable");
    expect(runProcessMock).not.toHaveBeenCalled();
  });
});

describe("antigravity environment test", () => {
  const helloOutput = JSON.stringify({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "hello" } });
  const check = async (version: ReturnType<typeof proc>, login: Record<string, unknown> = {}) => {
    loginStatusMock.mockResolvedValue(proc("", login));
    runProcessMock.mockImplementation(async (_id, _target, _command, args: string[]) =>
      args[0] === "--version" ? version : proc(helloOutput));
    const result = await testEnvironment({ companyId: "company-1", adapterType: "antigravity_local", config: { command: "agy", cwd: root } });
    return { status: result.status, codes: result.checks.map((item) => item.code) };
  };

  it("passes with a signed-in, current CLI", async () => {
    const result = await check(proc("1.6.0\n"));
    expect(result.status).toBe("pass");
    expect(result.codes).toContain("antigravity_hello_probe_passed");
  });

  it("warns about a version before 1.5.32", async () => {
    const result = await check(proc("1.5.31\n"));
    expect(result.status).toBe("warn");
    expect(result.codes).toContain("antigravity_version_outdated");
    expect(runProcessMock).toHaveBeenCalledTimes(1);
  });

  it("stops before the request when there is no sign-in", async () => {
    const result = await check(proc("1.6.0\n"), { exitCode: 1, stderr: "Error: not signed in; run 'agy login' to sign in" });
    expect(result.codes).toContain("antigravity_auth_missing");
    expect(runProcessMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["antigravity_sign_in_check_failed", { exitCode: 1, stderr: "Error: keyring is locked" }],
    ["antigravity_sign_in_check_failed", { exitCode: null, timedOut: true }],
    ["antigravity_network_unavailable", { exitCode: 1, stderr: "dial tcp: lookup oauth2.googleapis.com: no such host" }],
  ])("reports %s and not a missing sign-in when the check gives no answer", async (code, login) => {
    const result = await check(proc("1.6.0\n"), login);
    expect(result.status).toBe("fail");
    expect(result.codes).toContain(code);
    expect(result.codes).not.toContain("antigravity_auth_missing");
    expect(runProcessMock).toHaveBeenCalledTimes(1);
  });

  it("fails when the binary does not start", async () => {
    const result = await check(proc("", { exitCode: 3221225477 }));
    expect(result.status).toBe("fail");
    expect(result.codes).toContain("antigravity_version_unreadable");
  });
});

describe("antigravity command", () => {
  it("finds the official Windows install when agy is not on PATH", async () => {
    const install = path.join(root, "agy", "bin");
    await fs.mkdir(install, { recursive: true });
    await fs.writeFile(path.join(install, "agy.exe"), "");
    await expect(resolveAntigravityCommand({}, { PATH: "", LOCALAPPDATA: root }, "win32")).resolves.toBe(path.join(install, "agy.exe"));
    await expect(resolveAntigravityCommand({}, { PATH: install, LOCALAPPDATA: root }, "win32")).resolves.toBe("agy");
    await expect(resolveAntigravityCommand({ command: "custom" }, {}, "win32")).resolves.toBe("custom");
  });

  it("reads the model list and compares versions", () => {
    expect(parseAntigravityModelList("Fetching available models...\r\ngemini-4-neon-high\tGemini Neon (High)\r\n")).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
    ]);
    expect(["1.5.31", "1.5.32", "1.6.0", "2.0.0"].map(isSupportedAntigravityVersion)).toEqual([false, true, true, true]);
  });
});
