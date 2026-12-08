import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeLocalInstancePaths,
  expandHomePrefix,
  resolveCorpForgeHomeDir,
  resolveCorpForgeInstanceId,
} from "../config/home.js";

const ORIGINAL_ENV = { ...process.env };

describe("home path resolution", () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("defaults to ~/.corpforge and default instance", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "corpforge-home-paths-"));
    process.env.CORPFORGE_HOME = home;
    delete process.env.CORPFORGE_INSTANCE_ID;

    const paths = describeLocalInstancePaths();
    expect(paths.homeDir).toBe(home);
    expect(paths.instanceId).toBe("default");
    expect(paths.configPath).toBe(path.resolve(home, "instances", "default", "config.json"));
  });

  it("supports CORPFORGE_HOME and explicit instance ids", () => {
    process.env.CORPFORGE_HOME = "~/corpforge-home";

    const home = resolveCorpForgeHomeDir();
    expect(home).toBe(path.resolve(os.homedir(), "corpforge-home"));
    expect(resolveCorpForgeInstanceId("dev_1")).toBe("dev_1");
  });

  it("rejects invalid instance ids", () => {
    expect(() => resolveCorpForgeInstanceId("bad/id")).toThrow(/Invalid CORPFORGE_INSTANCE_ID/);
  });

  it("expands ~ prefixes", () => {
    expect(expandHomePrefix("~")).toBe(os.homedir());
    expect(expandHomePrefix("~/x/y")).toBe(path.resolve(os.homedir(), "x/y"));
  });
});
