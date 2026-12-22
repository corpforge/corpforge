import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@corpforge/adapter-utils";

const mocks = vi.hoisted(() => ({ process: vi.fn() }));
vi.mock("@corpforge/adapter-utils/execution-target", async (importOriginal) => ({
  ...await importOriginal<typeof import("@corpforge/adapter-utils/execution-target")>(),
  ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(),
  ensureAdapterExecutionTargetCommandResolvable: vi.fn(),
  runAdapterExecutionTargetProcess: mocks.process,
}));
import { execute } from "./execute.js";

type ProcessOptions = { onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void> };

describe("OpenCode run with a background server the agent left running", () => {
  let dir: string;
  let server: ChildProcess | null = null;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "corpforge-opencode-background-"));
    vi.stubEnv("XDG_CONFIG_HOME", dir);
    mocks.process.mockReset();
  });
  afterEach(async () => {
    if (server && server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    server = null;
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("stops the server OpenCode waits for, lets the turn finish and records what it stopped", async () => {
    mocks.process.mockImplementation(async (_runId: string, _target: unknown, _command: string, _args: string[], opts: ProcessOptions) => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      server = child;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const lines = [
        JSON.stringify({
          type: "tool_use",
          sessionID: "ses_fixture",
          part: {
            tool: "shell",
            state: {
              status: "completed",
              input: { background: true, command: "pnpm dev" },
              output: `Command moved to the background (shell ID: sh_server).\nPID: ${child.pid}\nOutput is streaming to: ${path.join(dir, "sh_server.out")}`,
              metadata: { metadata: { status: "running", shellID: "sh_server", pid: child.pid }, content: [] },
            },
          },
        }),
        JSON.stringify({ type: "background_wait", sessionID: "ses_fixture", jobs: [{ id: "sh_server", kind: "shell", title: "pnpm dev" }] }),
      ];
      let stdout = "";
      for (const line of lines) {
        stdout += `${line}\n`;
        await opts.onLog("stdout", `${line}\n`);
      }
      await exited;
      const resumed = JSON.stringify({ type: "text", sessionID: "ses_fixture", part: { text: "The server stopped; done." } });
      stdout += `${resumed}\n`;
      await opts.onLog("stdout", `${resumed}\n`);
      return { exitCode: 0, signal: null, timedOut: false, stdout, stderr: "", pid: 1, startedAt: new Date().toISOString() };
    });

    const ctx: AdapterExecutionContext = {
      runId: "run-fixture",
      agent: { id: "agent-fixture", companyId: "company-fixture", name: "Fixture", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command: process.execPath, model: "openai/fixture", cwd: dir, graceSec: 1,
        backgroundWaitTimeoutSec: 0.2, env: { OPENCODE_ALLOW_ALL_MODELS: "1" },
      },
      context: {},
      onLog: async () => {},
    };
    const result = await execute(ctx);

    expect(server?.exitCode !== null || server?.signalCode !== null).toBe(true);
    expect(result).toMatchObject({
      exitCode: 0,
      timedOut: false,
      errorMessage: null,
      resultJson: {
        unmanagedBackgroundTask: {
          kind: "opencode_background_wait_timeout",
          stopped: true,
          stopReason: "unmanaged_background_task_stopped",
          jobs: [{ id: "sh_server", command: "pnpm dev", outputFile: path.join(dir, "sh_server.out") }],
        },
      },
    });
    expect(result.summary).toContain("The server stopped; done.");
    expect(result.summary).toContain("CorpForge stopped background job sh_server (pnpm dev)");
  }, 30_000);
});
