import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { syncRemoteTextFilesWithHashSkip } from "./sandbox-callback-bridge.js";
import { runChildProcess } from "./server-utils.js";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";

describe("remote text file sync", () => {
  // `sha256sum <path>` starts its output with "\" when the path has a backslash,
  // as every Windows path does, so the hash never matched.
  it("verifies a file whose path contains a backslash", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-sync-"));
    const runner: CommandManagedRuntimeRunner = {
      execute: (input) => runChildProcess("remote-text-sync-test", input.command, input.args ?? [], {
        cwd: input.cwd ?? root, env: input.env ?? {}, stdin: input.stdin,
        timeoutSec: 30, graceSec: 1, onLog: async () => {},
      }),
    };
    const remotePath = path.join(root, process.platform === "win32" ? "file.txt" : "back\\slash.txt");
    try {
      const sync = () => syncRemoteTextFilesWithHashSkip({
        runner, remoteCwd: root, action: "stage fixture",
        files: [{ remoteDir: root, remotePath, body: "revisión ✅\n", label: "Fixture",
          action: "stage fixture", lockDir: path.join(root, ".lock") }],
      });
      await sync();
      await sync();

      expect(await readFile(remotePath, "utf8")).toBe("revisión ✅\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
