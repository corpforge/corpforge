import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runProcessMock = vi.hoisted(() => vi.fn());

vi.mock("@corpforge/adapter-utils/execution-target", () => ({
  ensureAdapterExecutionTargetCommandResolvable: async () => {},
  ensureAdapterExecutionTargetDirectory: async () => {},
  resolveAdapterExecutionTargetCwd: (_target: unknown, configured: string, fallback: string) => configured || fallback,
  runAdapterExecutionTargetProcess: runProcessMock,
}));

import { testEnvironment } from "./test.js";

const proc = (stdout: string, overrides: Record<string, unknown> = {}) => ({
  exitCode: 0, signal: null, timedOut: false, stderr: "", stdout, ...overrides,
});

let root = "";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "corpforge-antigravity-env-"));
  vi.stubEnv("USERPROFILE", root);
  vi.stubEnv("HOME", root);
  runProcessMock.mockReset();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function runTest(probe: ReturnType<typeof proc>) {
  runProcessMock.mockImplementation(async (_id, _target, _command, args: string[]) =>
    args[0] === "--version" ? proc("1.6.4\n") : args.includes("login") ? proc("") : probe);
  const result = await testEnvironment({ companyId: "company-1", adapterType: "antigravity_local", config: { command: "agy", cwd: root } });
  const probeArgs: string[] = runProcessMock.mock.calls.at(-1)![3];
  return { result, probeArgs };
}

describe("antigravity environment test conversation store", () => {
  it("sends the hello probe to the CorpForge store with the user's settings", async () => {
    const settings = path.join(root, ".gemini", "antigravity-cli", "settings.json");
    await fs.mkdir(path.dirname(settings), { recursive: true });
    await fs.writeFile(settings, "{}");
    const hello = JSON.stringify({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "hello" } });

    const { result, probeArgs } = await runTest(proc(hello));

    expect(result.status).toBe("pass");
    expect(probeArgs).toContain("--app_data_dir=corpforge-antigravity");
    expect(probeArgs).toContain("--no-server");
    const loginArgs: string[] = runProcessMock.mock.calls[1]![3];
    expect(loginArgs).toEqual(["--app_data_dir=corpforge-antigravity", "--settings", settings, "--no-server", "login", "--status"]);
    expect(probeArgs[probeArgs.indexOf("--settings") + 1]).toBe(settings);
  });

  it("fails with the fix when agy does not accept a separate store", async () => {
    runProcessMock.mockImplementation(async (_id, _target, _command, args: string[]) =>
      args[0] === "--version" ? proc("1.6.4\n") : proc("", { exitCode: 2, stderr: "flags provided but not defined: -app_data_dir\nUsage of agy.exe:" }));
    const result = await testEnvironment({ companyId: "company-1", adapterType: "antigravity_local", config: { command: "agy", cwd: root } });

    expect(result.status).toBe("fail");
    expect(result.checks.at(-1)).toMatchObject({ code: "antigravity_store_unsupported", level: "error" });
    expect(result.checks.at(-1)?.hint).toContain("agy update");
    expect(runProcessMock).toHaveBeenCalledTimes(2);
  });
});
