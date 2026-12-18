import { describe, expect, it } from "vitest";
import { localStdioHostEnvironment } from "./local-stdio-host-env.js";

const SELF = "C:\\Program Files\\CorpForge Desktop\\CorpForge Desktop.exe";

describe("localStdioHostEnvironment", () => {
  it("copies only the host keys a local MCP server needs", () => {
    const env = localStdioHostEnvironment("npx", {
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      PATHEXT: ".EXE",
      HOME: "/home/someone",
      DATABASE_URL: "postgres://secret",
      CORPFORGE_AGENT_JWT_SECRET: "secret",
    }, SELF);
    expect(env).toEqual({ PATH: "/usr/bin", SystemRoot: "C:\\Windows", PATHEXT: ".EXE" });
  });

  it("skips empty values", () => {
    expect(localStdioHostEnvironment("npx", { PATH: "", Path: "C:\\bin" }, SELF)).toEqual({ Path: "C:\\bin" });
  });

  // The desktop app runs the server with its own executable and
  // ELECTRON_RUN_AS_NODE. A connection that launches that executable as Node
  // (Obsidian) must keep the variable, or the app refuses to start (#58).
  it("keeps ELECTRON_RUN_AS_NODE when the server launches its own executable", () => {
    const env = localStdioHostEnvironment(SELF, { PATH: "C:\\bin", ELECTRON_RUN_AS_NODE: "1" }, SELF);
    expect(env).toEqual({ PATH: "C:\\bin", ELECTRON_RUN_AS_NODE: "1" });
  });

  it("does not pass ELECTRON_RUN_AS_NODE to other commands", () => {
    const env = localStdioHostEnvironment("npx", { PATH: "C:\\bin", ELECTRON_RUN_AS_NODE: "1" }, SELF);
    expect(env).toEqual({ PATH: "C:\\bin" });
  });

  it("adds nothing on a server that is not running inside Electron", () => {
    const env = localStdioHostEnvironment("/usr/bin/node", { PATH: "/usr/bin" }, "/usr/bin/node");
    expect(env).toEqual({ PATH: "/usr/bin" });
  });
});
