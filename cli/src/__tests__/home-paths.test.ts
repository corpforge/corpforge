import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeLocalInstancePaths,
  expandHomePrefix,
  resolveCrewforgeHomeDir,
  resolveCrewforgeInstanceId,
} from "../config/home.js";

const ORIGINAL_ENV = { ...process.env };

describe("home path resolution", () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("defaults to ~/.crewforge and default instance", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-home-paths-"));
    process.env.CREWFORGE_HOME = home;
    delete process.env.CREWFORGE_INSTANCE_ID;

    const paths = describeLocalInstancePaths();
    expect(paths.homeDir).toBe(home);
    expect(paths.instanceId).toBe("default");
    expect(paths.configPath).toBe(path.resolve(home, "instances", "default", "config.json"));
  });

  it("supports CREWFORGE_HOME and explicit instance ids", () => {
    process.env.CREWFORGE_HOME = "~/crewforge-home";

    const home = resolveCrewforgeHomeDir();
    expect(home).toBe(path.resolve(os.homedir(), "crewforge-home"));
    expect(resolveCrewforgeInstanceId("dev_1")).toBe("dev_1");
  });

  it("rejects invalid instance ids", () => {
    expect(() => resolveCrewforgeInstanceId("bad/id")).toThrow(/Invalid CREWFORGE_INSTANCE_ID/);
  });

  it("expands ~ prefixes", () => {
    expect(expandHomePrefix("~")).toBe(os.homedir());
    expect(expandHomePrefix("~/x/y")).toBe(path.resolve(os.homedir(), "x/y"));
  });
});
