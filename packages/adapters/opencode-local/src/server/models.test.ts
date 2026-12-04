import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as serverUtils from "@paperclipai/adapter-utils/server-utils";
import {
  discoverOpenCodeModels,
  ensureOpenCodeModelConfiguredAndAvailable,
  listOpenCodeModels,
  refreshOpenCodeModels,
  requireOpenCodeModelId,
  resetOpenCodeModelsCacheForTests,
} from "./models.js";
import { resetOpenCodeCliVersionCacheForTests } from "./cli-version.js";

describe("openCode models", () => {
  afterEach(() => {
    delete process.env.PAPERCLIP_OPENCODE_COMMAND;
    delete process.env.OPENCODE_ALLOW_ALL_MODELS;
    resetOpenCodeModelsCacheForTests();
    resetOpenCodeCliVersionCacheForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns an empty list when discovery command is unavailable", async () => {
    process.env.PAPERCLIP_OPENCODE_COMMAND =
      "__paperclip_missing_opencode_command__";
    await expect(listOpenCodeModels()).resolves.toEqual([]);
  });

  it("rejects when model is missing", async () => {
    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({ model: "" }),
    ).rejects.toThrow("OpenCode requires `adapterConfig.model`");
  });

  it("accepts a provider/model id without running discovery", () => {
    expect(requireOpenCodeModelId("openai/gpt-5.2-codex")).toBe(
      "openai/gpt-5.2-codex",
    );
  });

  it("rejects malformed provider/model ids before discovery", () => {
    expect(() => requireOpenCodeModelId("gpt-5.2-codex")).toThrow(
      "OpenCode requires `adapterConfig.model`",
    );
    expect(() => requireOpenCodeModelId("openai/")).toThrow(
      "OpenCode requires `adapterConfig.model`",
    );
  });

  it("proceeds with the configured model when discovery cannot run (probe is best-effort, never fatal)", async () => {
    process.env.PAPERCLIP_OPENCODE_COMMAND =
      "__paperclip_missing_opencode_command__";
    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({
        model: "openai/gpt-5",
      }),
    ).resolves.toEqual([{ id: "openai/gpt-5", label: "openai/gpt-5" }]);
  });

  it("skips the availability check when OPENCODE_ALLOW_ALL_MODELS is set in the run env", async () => {
    process.env.PAPERCLIP_OPENCODE_COMMAND =
      "__paperclip_missing_opencode_command__";
    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({
        model: "anthropic/tensorix/deepseek/deepseek-chat-v3.1",
        env: { OPENCODE_ALLOW_ALL_MODELS: "true" },
      }),
    ).resolves.toEqual([
      {
        id: "anthropic/tensorix/deepseek/deepseek-chat-v3.1",
        label: "anthropic/tensorix/deepseek/deepseek-chat-v3.1",
      },
    ]);
  });

  it("honours OPENCODE_ALLOW_ALL_MODELS from the process env", async () => {
    process.env.PAPERCLIP_OPENCODE_COMMAND =
      "__paperclip_missing_opencode_command__";
    process.env.OPENCODE_ALLOW_ALL_MODELS = "1";
    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({
        model: "anthropic/gateway/some-model",
      }),
    ).resolves.toEqual([
      {
        id: "anthropic/gateway/some-model",
        label: "anthropic/gateway/some-model",
      },
    ]);
  });

  it("still enforces provider/model format when OPENCODE_ALLOW_ALL_MODELS is set", async () => {
    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({
        model: "not-a-valid-id",
        env: { OPENCODE_ALLOW_ALL_MODELS: "true" },
      }),
    ).rejects.toThrow("OpenCode requires `adapterConfig.model`");
  });

  it("retries a transient `opencode models` failure with backoff before succeeding", async () => {
    vi.useFakeTimers();
    const spy = vi
      .spyOn(serverUtils, "runChildProcess")
      .mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "queued behind another opencode run",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: null,
        signal: null,
        timedOut: true,
        stdout: "",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "ollama/qwen2.5-coder:7b\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      });

    const promise = discoverOpenCodeModels();
    await vi.runAllTimersAsync();

    await expect(promise).resolves.toEqual([
      { id: "ollama/qwen2.5-coder:7b", label: "ollama/qwen2.5-coder:7b" },
    ]);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("refreshes a stale non-empty catalog before rejecting the configured model", async () => {
    const spy = vi
      .spyOn(serverUtils, "runChildProcess")
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "openrouter/example/stale-model\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "Models cache refreshed\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout:
          "openrouter/example/current-model\nopenrouter/deepseek/deepseek-v4-flash-0731\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      });

    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
      }),
    ).resolves.toContainEqual({
      id: "openrouter/deepseek/deepseek-v4-flash-0731",
      label: "openrouter/deepseek/deepseek-v4-flash-0731",
    });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[0]?.[2]).toEqual(["models"]);
    expect(spy.mock.calls[1]?.[2]).toEqual(["models", "--refresh"]);
    expect(spy.mock.calls[2]?.[2]).toEqual(["models"]);
  });

  it("still rejects when a refreshed non-empty catalog omits the configured model", async () => {
    const spy = vi
      .spyOn(serverUtils, "runChildProcess")
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "openrouter/example/stale-model\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "Models cache refreshed\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "openrouter/example/current-model\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      });

    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
      }),
    ).rejects.toThrow(
      "Configured OpenCode model is unavailable: openrouter/deepseek/deepseek-v4-flash-0731",
    );
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[1]?.[2]).toEqual(["models", "--refresh"]);
    expect(spy.mock.calls[2]?.[2]).toEqual(["models"]);
  });

  it("still rejects from the original catalog when post-refresh enumeration returns no models", async () => {
    const spy = vi
      .spyOn(serverUtils, "runChildProcess")
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "openrouter/example/stale-model\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "Models cache refreshed\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      });

    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
      }),
    ).rejects.toThrow("Available models: openrouter/example/stale-model");
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[1]?.[2]).toEqual(["models", "--refresh"]);
    expect(spy.mock.calls[2]?.[2]).toEqual(["models"]);
  });

  it("still rejects from the original catalog when refresh fails", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spy = vi
      .spyOn(serverUtils, "runChildProcess")
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "openrouter/example/stale-model\n",
        stderr: "",
        pid: 1,
        startedAt: new Date().toISOString(),
      })
      .mockRejectedValueOnce(new Error("refresh unavailable"));

    await expect(
      ensureOpenCodeModelConfiguredAndAvailable({
        model: "openrouter/deepseek/deepseek-v4-flash-0731",
      }),
    ).rejects.toThrow("Available models: openrouter/example/stale-model");
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]?.[2]).toEqual(["models", "--refresh"]);
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining(
        'refresh failed for "openrouter/deepseek/deepseek-v4-flash-0731"',
      ),
    );
  });

  it("surfaces the last error once retries are exhausted", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "queued behind another opencode run",
      pid: 1,
      startedAt: new Date().toISOString(),
    });

    const promise = discoverOpenCodeModels();
    const assertion = expect(promise).rejects.toThrow(
      "`opencode models` failed: queued behind another opencode run",
    );
    await vi.runAllTimersAsync();
    await assertion;
    expect(spy).toHaveBeenCalledTimes(3);
  });

  describe("with the agent's discovery context", () => {
    const ok = (stdout: string) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      pid: 1,
      startedAt: new Date().toISOString(),
    });

    // Answers `--version` with the given version and each `models` call with the next output.
    function mockCli(version: string, ...outputs: string[]) {
      let next = 0;
      return vi
        .spyOn(serverUtils, "runChildProcess")
        .mockImplementation(async (_runId, _command, args) => {
          if (args[0] === "--version") return ok(version);
          return ok(outputs[Math.min(next++, outputs.length - 1)] ?? "");
        });
    }

    const modelCalls = (spy: ReturnType<typeof mockCli>) =>
      spy.mock.calls.filter((call) => call[2][0] === "models");

    it("lists models with the agent's command and env, not the server's", async () => {
      process.env.PAPERCLIP_OPENCODE_COMMAND = "server-opencode";
      const spy = mockCli("1.18.32", "openai/gpt-5\n");

      await expect(
        listOpenCodeModels({
          config: {
            command: "agent-opencode",
            cwd: os.tmpdir(),
            env: { OPENAI_API_KEY: "agent-key" },
          },
        }),
      ).resolves.toEqual([{ id: "openai/gpt-5", label: "openai/gpt-5" }]);

      // Both the version probe and the listing use the agent's runtime.
      expect(spy).toHaveBeenCalledTimes(2);
      for (const call of spy.mock.calls) {
        expect(call[1]).toBe("agent-opencode");
        expect(call[3].cwd).toBe(os.tmpdir());
        expect(call[3].env.OPENAI_API_KEY).toBe("agent-key");
      }
    });

    it("lists without --standalone on OpenCode 1.x", async () => {
      const spy = mockCli("1.18.32", "openai/gpt-5\n");
      await listOpenCodeModels({ config: { command: "opencode" } });
      expect(modelCalls(spy).map((call) => call[2])).toEqual([["models"]]);
    });

    it("lists with --standalone on OpenCode 2.x", async () => {
      const spy = mockCli("2.0.1", "openai/gpt-5\n");
      await listOpenCodeModels({ config: { command: "opencode" } });
      expect(modelCalls(spy).map((call) => call[2])).toEqual([["models", "--standalone"]]);
    });

    it("lists with --standalone on OpenCode 2.x when there is no agent yet", async () => {
      const spy = mockCli("2.0.1", "openai/gpt-5\n");
      await listOpenCodeModels();
      expect(modelCalls(spy).map((call) => call[2])).toEqual([["models", "--standalone"]]);
    });

    // `opencode models --refresh` is an "Unrecognized flag" error on 2.3.0.
    it("refreshes on OpenCode 2.x by listing again, without --refresh, past the 60s cache", async () => {
      const spy = mockCli("opencode v2.3.0", "openai/old\n", "openai/new\n");
      const context = { config: { command: "opencode" } };

      await listOpenCodeModels(context);
      await expect(refreshOpenCodeModels(context)).resolves.toEqual([
        { id: "openai/new", label: "openai/new" },
      ]);
      // The refreshed catalog replaces the cached one.
      await expect(listOpenCodeModels(context)).resolves.toEqual([
        { id: "openai/new", label: "openai/new" },
      ]);

      expect(modelCalls(spy).map((call) => call[2])).toEqual([
        ["models", "--standalone"],
        ["models", "--standalone"],
      ]);
    });

    it("never passes --refresh when a 2.x run rechecks a missing model", async () => {
      const spy = mockCli("2.3.0", "openai/old\n", "openai/old\nopenai/wanted\n");

      await expect(
        ensureOpenCodeModelConfiguredAndAvailable({
          model: "openai/wanted",
          standalone: true,
        }),
      ).resolves.toContainEqual({ id: "openai/wanted", label: "openai/wanted" });

      expect(modelCalls(spy).map((call) => call[2])).toEqual([
        ["models", "--standalone"],
        ["models", "--standalone"],
      ]);
    });

    it("throws a readable error instead of returning an empty list when discovery fails", async () => {
      vi.useFakeTimers();
      vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({
        ...ok(""),
        exitCode: 1,
        stderr: "provider auth missing",
      });

      const promise = listOpenCodeModels({ config: { command: process.execPath } });
      const assertion = expect(promise).rejects.toThrow(
        "`opencode models` failed with exit code 1.",
      );
      await vi.runAllTimersAsync();
      await assertion;
    });

    it("drops the PATH dump from a spawn failure", async () => {
      vi.spyOn(serverUtils, "runChildProcess").mockRejectedValue(
        new Error('Failed to start command "nope" in "/w". Verify adapter command, working directory, and PATH (/usr/bin).'),
      );

      await expect(listOpenCodeModels({ config: { command: "nope" } })).rejects.toThrow(
        new Error('Failed to start command "nope" in "/w".'),
      );
    });

    it("lists from the server cwd when the agent cwd does not exist yet", async () => {
      const spy = mockCli("1.18.32", "openai/gpt-5\n");
      await listOpenCodeModels({ config: { command: "opencode", cwd: "/not/created/yet" } });
      expect(spy.mock.calls.map((call) => call[3].cwd)).toEqual([process.cwd(), process.cwd()]);
    });

    it("keeps a missing cwd for a relative command, so the error names it", async () => {
      const spy = mockCli("1.18.32", "openai/gpt-5\n");
      await listOpenCodeModels({ config: { command: "./bin/opencode", cwd: "/not/created/yet" } });
      expect(modelCalls(spy).map((call) => call[3].cwd)).toEqual(["/not/created/yet"]);
    });

    async function failedListing(stderr: string, env: Record<string, string> = {}) {
      vi.useFakeTimers();
      vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({ ...ok(""), exitCode: 1, stderr });
      const promise = listOpenCodeModels({ config: { command: process.execPath, env } }).catch((error: Error) => error.message);
      await vi.runAllTimersAsync();
      return (await promise) as string;
    }

    // stderr captured from OpenCode 1.18.32 with a placeholder value in the broken file.
    it.each([
      ["jsonc", "\u001b[91m\u001b[1mError: \u001b[0mConfig file at /h\\config\\opencode\\opencode.json is not valid JSON(C): \n--- JSONC Input ---\n{\n  \"provider\": { \"x-gateway\": \"SENTINEL9f3aVALUE\" \n\n--- Errors ---\nCloseBraceExpected at line 3, column 1\nCloseBraceExpected at line 3, column 1\n--- End ---\r\n", "`opencode models` failed: Error: Config file at /h\\config\\opencode\\opencode.json is not valid JSON(C): CloseBraceExpected at line 3, column 1"],
      ["schemaArray", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected string | undefined, got [\"SENTINEL9f3aVALUE\"] provider.p.options.apiKey\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value at provider.p.options.apiKey"],
      ["schemaProvider", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected ProviderConfig, got \"SENTINEL9f3aVALUE\" provider.p\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value at provider.p"],
      ["schemaHeaders", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected object | undefined, got [\"SENTINEL9f3aVALUE\"] mcp.gw.headers\n↳ Missing key mcp.gw.enabled\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value at mcp.gw.headers ↳ Missing key mcp.gw.enabled"],
      ["mcpTypo", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected { readonly \"type\": \"local\", ... } | { readonly \"type\": \"remote\", ... }, got {\"type\":\"remtoe\",\"url\":\"http://127.0.0.1:9\",\"headers\":{\"x-thing\":\"SENTINEL9f3aVALUE\"}} mcp.gw\n↳ Missing key mcp.gw.enabled\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value at mcp.gw ↳ Missing key mcp.gw.enabled"],
      ["crOnly", "\u001b[91m\u001b[1mError: \u001b[0mConfig file at /h\\config\\opencode\\opencode.json is not valid JSON(C): \n--- JSONC Input ---\n{\r  \"provider\": { \"x-gateway\": \"SENTINEL9f3aVALUE\",\r  \"other\": \"SENTINEL9f3aVALUE\" \r\n--- Errors ---\nCloseBraceExpected at line 1, column 85\n   Line 1: {\r  \"provider\": { \"x-gateway\": \"SENTINEL9f3aVALUE\",\r  \"other\": \"SENTINEL9f3aVALUE\" \r\n                                                                                              ^\nCloseBraceExpected at line 1, column 85\n   Line 1: {\r  \"provider\": { \"x-gateway\": \"SENTINEL9f3aVALUE\",\r  \"other\": \"SENTINEL9f3aVALUE\" \r\n                                                                                              ^\n--- End ---\r\n", "`opencode models` failed: Error: Config file at /h\\config\\opencode\\opencode.json is not valid JSON(C): CloseBraceExpected at line 1, column 85"],
      ["commentMarker", "\u001b[91m\u001b[1mError: \u001b[0mConfig file at /h\\config\\opencode\\opencode.json is not valid JSON(C): \n--- JSONC Input ---\n{\n  // --- Errors ---\n  \"provider\": { \"x-gateway\": \"SENTINEL9f3aVALUE\" \n\n--- Errors ---\nCloseBraceExpected at line 4, column 1\nCloseBraceExpected at line 4, column 1\n--- End ---\r\n", "`opencode models` failed: Error: Config file at /h\\config\\opencode\\opencode.json is not valid JSON(C): CloseBraceExpected at line 4, column 1"],
      ["multiline", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected string | undefined, got [\"SENTINEL9f3aVALUE\\nSENTINEL9f3aVALUE\",{\"deep\":\"SENTINEL9f3aVALUE\"}] provider.p.options.apiKey\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value at provider.p.options.apiKey"],
      ["cmdDesc", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\command\\deploy.md: SchemaError: Expected string | undefined, got [\"use password SENTINEL7c1dVALUE\"]\n  at [\"description\"]\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\command\\deploy.md ↳ Invalid value at description"],
      ["cmdModel", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\command\\deploy.md: SchemaError: Expected string | undefined, got {\"key\":\"SENTINEL7c1dVALUE\"}\n  at [\"model\"]\nExpected boolean | undefined, got \"also SENTINEL7c1dVALUE\"\n  at [\"subtask\"]\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\command\\deploy.md ↳ Invalid value at model ↳ Invalid value at subtask"],
      ["cmdInHome", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\.opencode\\command\\deploy.md: SchemaError: Expected string | undefined, got [\"SENTINEL7c1dVALUE\"]\n  at [\"agent\"]\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\.opencode\\command\\deploy.md ↳ Invalid value at agent"],
      ["commandSchema", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\command\\c.md: SchemaError: Expected boolean | undefined, got \"word SENTINEL7c1dVALUE\"\n  at [\"subtask\"]\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\command\\c.md ↳ Invalid value at subtask"],
      ["rootString", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected Config, got \"word SENTINEL7c1dVALUE\" \r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value"],
      ["oddKey", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected number | false | undefined, got \"zz\" provider.my SENTINEL7c1dVALUE.options.timeout\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value"],
      ["permKey", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected PermissionActionConfig, got \"nope\" permission.bash.curl -H x SENTINEL7c1dVALUE\n↳ Expected PermissionActionConfig, got \"nope\" permission.bash.curl -H x SENTINEL7c1dVALUE\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value"],
      ["newlineKey", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json\n↳ Expected { readonly \"type\": \"local\", ... } | { readonly \"type\": \"remote\", ... }, got {\"type\":\"zzz\"} mcp.a\nerror SENTINEL7c1dVALUE\n↳ Missing key mcp.a\nerror SENTINEL7c1dVALUE.enabled\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json ↳ Invalid value at mcp.a ↳ Missing key mcp.a"],
      ["fileRefMissing", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json: bad file reference: \"{file:./nope-SENTINEL7c1dVALUE}\" /h\\config\\opencode\\nope-SENTINEL7c1dVALUE does not exist\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json (bad file reference)"],
      ["fileRefNested", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at /h\\config\\opencode\\opencode.json: bad file reference: \"{file:SENTINEL7c1dVALUE}\" /h\\config\\opencode\\SENTINEL7c1dVALUE does not exist\r\n", "`opencode models` failed: Error: Configuration is invalid at /h\\config\\opencode\\opencode.json (bad file reference)"],
      ["contentEnvSchema", "\u001b[91m\u001b[1mError: \u001b[0mConfiguration is invalid at OPENCODE_CONFIG_CONTENT\n↳ Expected string | undefined, got [\"word SENTINEL7c1dVALUE\"] username\r\n", "`opencode models` failed: Error: Configuration is invalid at OPENCODE_CONFIG_CONTENT ↳ Invalid value at username"],
      ["contentEnvBad", "\u001b[91m\u001b[1mError: \u001b[0mConfig file at OPENCODE_CONFIG_CONTENT is not valid JSON(C): \n--- JSONC Input ---\n{ \"x\": \"SENTINEL7c1dVALUE\" \n--- Errors ---\nCloseBraceExpected at line 1, column 28\n   Line 1: { \"x\": \"SENTINEL7c1dVALUE\" \n                                     ^\n--- End ---\r\n", "`opencode models` failed: Error: Config file at OPENCODE_CONFIG_CONTENT is not valid JSON(C): CloseBraceExpected at line 1, column 28"],
    ])("explains a broken config (%s) without quoting its values", async (_name, stderr, expected) => {
      const message = await failedListing(stderr);
      expect(message).not.toContain("SENTINEL");
      expect(message).toBe(expected);
    });

    const generic = "`opencode models` failed with exit code 1. Test the agent's environment for details.";

    it.each([
      ["an unrecognized error", "Error: provider rejected SENTINEL9f3aVALUE\n"],
      ["an unrecognized first line", "SENTINEL9f3aVALUE\n"],
      [
        "output cut at the capture limit",
        `Error: Configuration is invalid at /h/SENTINEL9f3aVALUE.json\n`.padEnd(serverUtils.MAX_CAPTURE_BYTES, "x"),
      ],
    ])("shows a generic message for %s", async (_name, stderr) => {
      await expect(failedListing(stderr)).resolves.toBe(generic);
    });

    it("recognizes a config error after CLI progress output", async () => {
      await expect(failedListing("Performing one time database migration...\nError: Configuration is invalid at /h/opencode.json\n"))
        .resolves.toBe("`opencode models` failed: Error: Configuration is invalid at /h/opencode.json");
    });

    it("redacts configured and host secrets from a config path but keeps ordinary paths", async () => {
      process.env.SOME_HOST_SECRET = "hostsecretvalue123456";
      const kept = path.join(os.tmpdir(), "agent-config-home");
      const env = {
        MY_TOKEN: "s3cr3t!",
        TRAILING_SECRET: "trailing-value-1234\n",
        QUOTED_SETTING: 'say "quoted" setting',
        XDG_CONFIG_HOME: kept,
      };
      try {
        const file = [kept, env.MY_TOKEN, "trailing-value-1234", 'say \\"quoted\\" setting', "hostsecretvalue123456", "opencode.json"].join("/");
        const message = await failedListing(`Error: Configuration is invalid at ${file}\n`, env);
        for (const secret of ["s3cr3t", "trailing-value", "quoted", "hostsecretvalue"]) {
          expect(message).not.toContain(secret);
        }
        expect(message).toContain(`Configuration is invalid at ${kept}/`);
      } finally {
        delete process.env.SOME_HOST_SECRET;
      }
    });

    it("redacts a secret used as a config key", async () => {
      const message = await failedListing(
        'Error: Configuration is invalid at /h/opencode.json\n↳ Expected string, got ["x"] mcp.gw.headers.zzsecretkey99\n',
        { MY_TOKEN: "zzsecretkey99" },
      );
      expect(message).not.toContain("zzsecretkey99");
      expect(message).toContain("Invalid value at mcp.gw.headers.");
    });

    it("names a command that does not exist when the shell only reports an exit code", async () => {
      vi.useFakeTimers();
      vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({ ...ok(""), exitCode: 1, stderr: "shell says no\n" });
      const command = path.join(os.tmpdir(), "no-such-dir", "opencode.cmd");
      const promise = listOpenCodeModels({ config: { command } }).catch((error: Error) => error.message);
      await vi.waitFor(async () => {
        await vi.runAllTimersAsync();
        await expect(Promise.race([promise, Promise.resolve("pending")])).resolves.not.toBe("pending");
      });
      await expect(promise).resolves.toBe(`Command is not executable: "${command}" (resolved: "${command}")`);
    });

    it("does not show an unexpected spawn error", async () => {
      vi.useFakeTimers();
      vi.spyOn(serverUtils, "runChildProcess").mockRejectedValue(
        new TypeError("The argument 'options.env' must be a string without null bytes. Received 'SENTINEL9f3aVALUE\\x00'"),
      );
      const promise = listOpenCodeModels({ config: { command: "opencode" } }).catch((error: Error) => error.message);
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe("`opencode models` failed.");
    });

    // Runs and the environment test keep the message they had before.
    it("leaves the message outside the selector as the CLI's first line", async () => {
      vi.useFakeTimers();
      vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue({
        ...ok(""), exitCode: 1, stderr: "ProviderModelNotFoundError in /home/op/opencode\nsecond line\n",
      });
      const promise = discoverOpenCodeModels({ env: { ...process.env } }).catch((error: Error) => error.message);
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toBe("`opencode models` failed: ProviderModelNotFoundError in /home/op/opencode");
    });

    it("keeps the refreshed catalog when a list starts during a 1.x refresh", async () => {
      let finishRefresh = () => {};
      let listings = 0;
      vi.spyOn(serverUtils, "runChildProcess").mockImplementation(async (_runId, _command, args) => {
        if (args[0] === "--version") return ok("1.18.32");
        if (args.includes("--refresh")) {
          await new Promise<void>((resolve) => { finishRefresh = resolve; });
          return ok("Models cache refreshed\n");
        }
        listings += 1;
        return ok(listings === 1 ? "openai/old\n" : "openai/new\n");
      });
      const context = { config: { command: "opencode" } };

      const refresh = refreshOpenCodeModels(context);
      await vi.waitFor(() => expect(finishRefresh).not.toBe(undefined));
      await new Promise((resolve) => setTimeout(resolve, 20));
      await listOpenCodeModels(context);
      finishRefresh();
      await refresh;

      await expect(listOpenCodeModels(context)).resolves.toEqual([{ id: "openai/new", label: "openai/new" }]);
    });

    it("keeps rejecting a missing model after a refresh returns nothing", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      mockCli("2.3.0", "openai/old\n", "", "openai/old\n", "");
      const run = () => ensureOpenCodeModelConfiguredAndAvailable({ model: "openai/typo", command: "opencode", standalone: true });

      await expect(run()).rejects.toThrow("Configured OpenCode model is unavailable");
      await expect(run()).rejects.toThrow("Configured OpenCode model is unavailable");
    });

    it("does not let a listing that started before a refresh replace the refreshed cache", async () => {
      let releaseSlow = () => {};
      let listings = 0;
      vi.spyOn(serverUtils, "runChildProcess").mockImplementation(async (_runId, _command, args) => {
        if (args[0] === "--version") return ok("2.3.0");
        listings += 1;
        if (listings > 1) return ok("openai/new\n");
        await new Promise<void>((resolve) => { releaseSlow = resolve; });
        return ok("openai/old\n");
      });
      const context = { config: { command: "opencode" } };

      const slow = listOpenCodeModels(context);
      await vi.waitFor(() => expect(listings).toBe(1));
      await refreshOpenCodeModels(context);
      releaseSlow();
      await slow;

      await expect(listOpenCodeModels(context)).resolves.toEqual([{ id: "openai/new", label: "openai/new" }]);
    });

    it("does not serve the old catalog after a refresh returns no models", async () => {
      mockCli("2.3.0", "openai/old\n", "");
      const context = { config: { command: "opencode" } };

      await listOpenCodeModels(context);
      await expect(refreshOpenCodeModels(context)).resolves.toEqual([]);
      await expect(listOpenCodeModels(context)).resolves.toEqual([]);
    });

    it("refresh runs `opencode models --refresh` and bypasses the 60s cache", async () => {
      const spy = mockCli(
        "1.18.32",
        "openai/old\n",
        "Models cache refreshed\n",
        "openai/old\nopenai/new\n",
      );
      const context = { config: { command: "opencode" } };

      await expect(listOpenCodeModels(context)).resolves.toEqual([
        { id: "openai/old", label: "openai/old" },
      ]);
      // A second plain list is served from the cache without a new listing.
      await listOpenCodeModels(context);
      expect(modelCalls(spy)).toHaveLength(1);

      const refreshed = await refreshOpenCodeModels(context);
      expect(refreshed.map((model) => model.id)).toEqual([
        "openai/new",
        "openai/old",
      ]);
      expect(modelCalls(spy).map((call) => call[2])).toEqual([
        ["models"],
        ["models", "--refresh"],
        ["models"],
      ]);
    });
  });
});
