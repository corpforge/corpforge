import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { localStdioHostEnvironment, localStdioSpawnEnvironment } from "./local-stdio-host-env.js";
import { OBSIDIAN_STDIO_TEMPLATE, obsidianVaultCommand } from "./obsidian-connection.js";

const SELF = "C:\\Program Files\\CorpForge Desktop\\CorpForge Desktop.exe";

describe("localStdioHostEnvironment", () => {
  it("copies only the host keys a local MCP server needs", () => {
    const env = localStdioHostEnvironment({
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      PATHEXT: ".EXE",
      HOME: "/home/someone",
      ELECTRON_RUN_AS_NODE: "1",
      DATABASE_URL: "postgres://secret",
      CORPFORGE_AGENT_JWT_SECRET: "secret",
    });
    expect(env).toEqual({ PATH: "/usr/bin", SystemRoot: "C:\\Windows", PATHEXT: ".EXE" });
  });

  it("skips empty values", () => {
    expect(localStdioHostEnvironment({ PATH: "", Path: "C:\\bin" })).toEqual({ Path: "C:\\bin" });
  });
});

// The desktop app runs the server with its own executable and
// ELECTRON_RUN_AS_NODE. A connection that launches that executable as Node
// (Obsidian) must keep the variable, or the app refuses to start (#58).
describe("localStdioSpawnEnvironment", () => {
  it("keeps ELECTRON_RUN_AS_NODE when the command is the server's own executable", () => {
    const env = localStdioSpawnEnvironment({ PATH: "C:\\bin" }, SELF, { ELECTRON_RUN_AS_NODE: "1" }, SELF);
    expect(env).toEqual({ PATH: "C:\\bin", ELECTRON_RUN_AS_NODE: "1" });
  });

  it("does not pass ELECTRON_RUN_AS_NODE to other commands", () => {
    const env = localStdioSpawnEnvironment({ PATH: "C:\\bin" }, "npx", { ELECTRON_RUN_AS_NODE: "1" }, SELF);
    expect(env).toEqual({ PATH: "C:\\bin" });
  });

  it("adds nothing on a server that is not running inside Electron", () => {
    const env = localStdioSpawnEnvironment({ PATH: "/usr/bin" }, "/usr/bin/node", {}, "/usr/bin/node");
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("does not change the environment it is given", () => {
    const base = { PATH: "C:\\bin" };
    localStdioSpawnEnvironment(base, SELF, { ELECTRON_RUN_AS_NODE: "1" }, SELF);
    expect(base).toEqual({ PATH: "C:\\bin" });
  });

  describe("for an Obsidian connection", () => {
    const vault = mkdtempSync(path.join(tmpdir(), "corpforge obsidian env-"));
    afterAll(() => rmSync(vault, { recursive: true, force: true }));

    // The Obsidian template has no command of its own: the gateway resolves it
    // per connection, so the variable must follow the resolved command.
    it("keeps ELECTRON_RUN_AS_NODE for the command the gateway resolves", () => {
      expect(OBSIDIAN_STDIO_TEMPLATE.command).toBeNull();
      const { command } = obsidianVaultCommand({
        templateId: "corpforge.obsidian-vault", methodConfig: { vaultPath: vault },
      });
      const env = localStdioSpawnEnvironment({ PATH: "C:\\bin" }, command, { ELECTRON_RUN_AS_NODE: "1" });
      expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    });
  });
});
