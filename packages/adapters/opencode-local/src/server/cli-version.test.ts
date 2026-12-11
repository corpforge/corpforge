import * as serverUtils from "@corpforge/adapter-utils/server-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectOpenCodeCliVersion, parseOpenCodeCliVersion, resetOpenCodeCliVersionCacheForTests } from "./cli-version.js";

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

describe("parseOpenCodeCliVersion", () => {
  it("reads a version that a colour-forcing environment printed with ANSI codes", () => {
    // `opencode --version` under FORCE_COLOR, as the CorpForge server spawns it.
    const coloured = "\u001b[1mopencode\u001b[0m \u001b[2mv\u001b[0m\u001b[1m2.3.0\u001b[0m\n";

    expect(parseOpenCodeCliVersion(coloured)).toEqual({ version: "2.3.0", major: 2, minor: 3, patch: 0 });
  });

  it.each(["opencode v2.3.0", "1.18.34", "opencode 1.18.34"])("reads %s", (output) => {
    expect(parseOpenCodeCliVersion(output)).not.toBeNull();
  });
});
