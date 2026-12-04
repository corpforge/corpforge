import * as serverUtils from "@paperclipai/adapter-utils/server-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectOpenCodeCliVersion, resetOpenCodeCliVersionCacheForTests } from "./cli-version.js";

const result = (overrides: Partial<serverUtils.RunProcessResult>): serverUtils.RunProcessResult => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  pid: 1,
  startedAt: new Date().toISOString(),
  ...overrides,
});
const probe = { command: "opencode", cwd: "/workspace", env: { PATH: "/bin" } };

describe("detectOpenCodeCliVersion cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetOpenCodeCliVersionCacheForTests();
  });

  it.each([
    ["could not start", () => Promise.reject(new Error("Failed to start command"))],
    ["timed out", () => Promise.resolve(result({ timedOut: true, exitCode: null }))],
    ["printed no version", () => Promise.resolve(result({ exitCode: 1, stderr: "broken wrapper" }))],
  ])("probes again after a probe that %s", async (_label, failure) => {
    const spy = vi.spyOn(serverUtils, "runChildProcess")
      .mockImplementationOnce(failure)
      .mockResolvedValue(result({ stdout: "opencode v2.3.0" }));

    await expect(detectOpenCodeCliVersion(probe)).resolves.toBeNull();
    await expect(detectOpenCodeCliVersion(probe)).resolves.toMatchObject({ major: 2 });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("reuses a detected version", async () => {
    const spy = vi.spyOn(serverUtils, "runChildProcess").mockResolvedValue(result({ stdout: "1.18.32" }));

    await detectOpenCodeCliVersion(probe);
    await expect(detectOpenCodeCliVersion(probe)).resolves.toMatchObject({ major: 1 });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
