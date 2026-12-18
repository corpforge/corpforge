import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@corpforge/adapter-utils";

const runProcessMock = vi.hoisted(() => vi.fn());

vi.mock("@corpforge/adapter-utils/execution-target", () => ({
  adapterExecutionTargetIsRemote: (target: { kind?: string } | null) => target?.kind === "remote",
  ensureAdapterExecutionTargetCommandResolvable: async () => {},
  readAdapterExecutionTarget: ({ executionTarget }: { executionTarget?: unknown }) => executionTarget ?? null,
  resolveAdapterExecutionTargetCommandForLogs: async () => "kiro-cli",
  runAdapterExecutionTargetProcess: runProcessMock,
}));

import { parseKiroModelList, resolveKiroCommand } from "./command.js";
import { execute } from "./execute.js";

let root = "";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "corpforge-kiro-local-"));
  runProcessMock.mockReset();
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function makeContext(
  config: Record<string, unknown> = {},
  overrides: Partial<AdapterExecutionContext> = {},
): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Kiro Agent", adapterType: "kiro_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "kiro-cli", cwd: root, corpforgeRuntimeSkills: [], ...config },
    context: {},
    onLog: async () => {},
    ...overrides,
  };
}

const line = (type: string, data: Record<string, unknown>) => JSON.stringify({ type, data });

function succeeded(credits = 2.5) {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stderr: "",
    stdout: [
      line("metadata", { sessionId: "sess_new", meteringUsage: [{ value: credits, unit: "credit" }] }),
      line("runFinished", { sessionId: "sess_new", status: "success", finalText: "done" }),
    ].join("\n"),
  };
}

const missingSession = {
  exitCode: 1,
  signal: null,
  timedOut: false,
  stderr: "error: ACP load_session failed",
  stdout: line("runError", { sessionId: null, stage: "init", message: "Session 'sess_old' not found" }),
};

describe("kiro execute", () => {
  it("runs headless with the prompt on stdin and prices the credits used", async () => {
    runProcessMock.mockResolvedValue(succeeded(2.5));

    const result = await execute(makeContext({ model: "claude-haiku-5.5", effort: "low" }));

    const [, , command, args, options] = runProcessMock.mock.calls[0]!;
    expect(command).toBe("kiro-cli");
    expect(args).toEqual([
      "chat", "--agent-engine", "v3", "--no-interactive", "--trust-all-tools", "--trust-workspace",
      "--output-format", "stream-json", "--model", "claude-haiku-5.5", "--effort", "low",
    ]);
    expect(options.stdin.length).toBeGreaterThan(0);
    expect(result).toMatchObject({
      exitCode: 0,
      errorMessage: null,
      summary: "done",
      sessionId: "sess_new",
      sessionParams: { sessionId: "sess_new", cwd: root },
      billingType: "credits",
      costStatus: "estimated",
      resultJson: { credits: 2.5 },
    });
    expect(result.costUsd).toBeCloseTo(0.1);
  });

  it("uses the configured credit price", async () => {
    runProcessMock.mockResolvedValue(succeeded(10));
    const result = await execute(makeContext({ usdPerCredit: 0.02 }));
    expect(result.costUsd).toBeCloseTo(0.2);
  });

  it("omits effort on the auto model", async () => {
    runProcessMock.mockResolvedValue(succeeded());
    await execute(makeContext({ effort: "high" }));
    expect(runProcessMock.mock.calls[0]![3]).not.toContain("--effort");
  });

  it("leaves a run with no usage receipt unpriced", async () => {
    runProcessMock.mockResolvedValue({ exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" });
    const result = await execute(makeContext({ timeoutSec: 5 }));
    expect(result).toMatchObject({ timedOut: true, costUsd: null, costStatus: "unpriced" });
  });

  it("retries with a fresh session when the saved one is gone", async () => {
    runProcessMock.mockResolvedValueOnce(missingSession).mockResolvedValueOnce(succeeded());

    const result = await execute(
      makeContext({}, {
        runtime: { sessionId: "sess_old", sessionParams: { sessionId: "sess_old", cwd: root }, sessionDisplayId: null, taskKey: null },
      }),
    );

    expect(runProcessMock.mock.calls[0]![3]).toContain("--resume-id");
    expect(runProcessMock.mock.calls[1]![3]).not.toContain("--resume-id");
    expect(result.sessionId).toBe("sess_new");
  });

  it("reports a login failure with its own error code", async () => {
    runProcessMock.mockResolvedValue({
      exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "error: You are not logged in",
    });
    const result = await execute(makeContext());
    expect(result.errorCode).toBe("kiro_auth_required");
    expect(result.errorMessage).toBe("error: You are not logged in");
  });

  it("copies selected skills to a temporary directory and removes it afterwards", async () => {
    const source = path.join(root, "source-skill");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "SKILL.md"), "# demo");
    let skillRoot = "";
    runProcessMock.mockImplementation(async (_id, _target, _command, _args, options) => {
      skillRoot = /Skill root for this run: (.+)/.exec(options.stdin)![1]!.trim();
      await fs.access(path.join(skillRoot, "demo", "SKILL.md"));
      return succeeded();
    });

    await execute(
      makeContext({
        corpforgeRuntimeSkills: [{ key: "demo", runtimeName: "demo", source }],
        corpforgeSkillSync: { desiredSkills: ["demo"] },
      }),
    );

    expect(skillRoot.startsWith(root)).toBe(false);
    await expect(fs.access(skillRoot)).rejects.toThrow();
  });

  describe("CorpForge MCP servers of the run", () => {
    const runtimeMcp = {
      getServers: () => [
        { name: "Obsidian", url: "http://127.0.0.1:3100/mcp/gateways/gw_1", token: "secret-one", connectionId: "c1-x" },
        { name: "Obsidian", url: "http://127.0.0.1:3100/mcp/gateways/gw_2", token: "secret-two", connectionId: "c2-x" },
      ],
    };
    const agentFiles = async () => fs.readdir(path.join(root, "kiro-home", "agents")).catch(() => [] as string[]);

    it("passes them through a run agent file and removes it afterwards", async () => {
      let agentFile = "";
      let options: { env: Record<string, string>; stdin: string } | null = null;
      runProcessMock.mockImplementation(async (_id, _target, _command, args: string[], opts) => {
        options = opts;
        const name = args[args.indexOf("--agent") + 1]!;
        agentFile = await fs.readFile(path.join(root, "kiro-home", "agents", `${name}.json`), "utf8");
        return succeeded();
      });
      const metas: unknown[] = [];

      await execute(makeContext(
        { env: { KIRO_HOME: path.join(root, "kiro-home") } },
        { runtimeMcp, onMeta: async (meta) => { metas.push(meta); } },
      ));

      const agent = JSON.parse(agentFile);
      expect(agent).toMatchObject({ tools: ["*"], includeMcpJson: true });
      expect(Object.keys(agent.mcpServers)).toEqual(["obsidian", "obsidian_2"]);
      // Kiro expands ${VAR} in headers, so the bearer tokens never reach the disk.
      const tokens = Object.values(agent.mcpServers as Record<string, { url: string; headers: { Authorization: string } }>)
        .map(({ headers }) => options!.env[/^Bearer \$\{(\w+)\}$/.exec(headers.Authorization)![1]!]);
      expect(tokens).toEqual(["secret-one", "secret-two"]);
      for (const text of [agentFile, options!.stdin, JSON.stringify(metas)]) {
        expect(text).not.toMatch(/secret-(one|two)/);
      }
      expect(await agentFiles()).toEqual([]);
    });

    it("removes the agent file when the run fails", async () => {
      runProcessMock.mockRejectedValue(new Error("spawn failed"));
      await expect(execute(makeContext({ env: { KIRO_HOME: path.join(root, "kiro-home") } }, { runtimeMcp }))).rejects.toThrow("spawn failed");
      expect(await agentFiles()).toEqual([]);
    });

    it.each([[["--agent", "mine"]], [["--agent=mine"]]])("keeps the operator's agent %j and says the tools are missing", async (extraArgs) => {
      runProcessMock.mockResolvedValue(succeeded());
      const logs: string[] = [];
      await execute(makeContext(
        { extraArgs, env: { KIRO_HOME: path.join(root, "kiro-home") } },
        { runtimeMcp, onLog: async (_stream, chunk) => { logs.push(chunk); } },
      ));
      const args: string[] = runProcessMock.mock.calls[0]![3];
      expect(args.filter((arg) => arg.startsWith("--agent") && arg !== "--agent-engine")).toEqual([extraArgs[0]]);
      expect(logs.join("")).toContain("not available");
    });
  });

  it("refuses a remote execution target", async () => {
    const result = await execute(makeContext({}, { executionTarget: { kind: "remote" } as never }));
    expect(result.errorCode).toBe("adapter_engine_unavailable");
    expect(runProcessMock).not.toHaveBeenCalled();
  });
});

describe("kiro command resolution", () => {
  it("finds the Windows install when kiro-cli is not on PATH", async () => {
    const install = path.join(root, "Kiro-Cli");
    await fs.mkdir(install);
    await fs.writeFile(path.join(install, "kiro-cli.exe"), "");
    await expect(resolveKiroCommand({}, { PATH: "", LOCALAPPDATA: root }, "win32")).resolves.toBe(
      path.join(install, "kiro-cli.exe"),
    );
    await expect(resolveKiroCommand({}, { PATH: install, LOCALAPPDATA: root }, "win32")).resolves.toBe("kiro-cli");
    await expect(resolveKiroCommand({ command: "custom" }, {}, "win32")).resolves.toBe("custom");
  });

  it("reads the model list", () => {
    expect(
      parseKiroModelList('{"models":[{"model_id":"auto","model_name":"auto"},{"model_id":"glm-5","model_name":"glm-5"}]}'),
    ).toEqual([{ id: "auto", label: "Auto" }, { id: "glm-5", label: "glm-5" }]);
    expect(parseKiroModelList("not json")).toEqual([]);
  });
});
