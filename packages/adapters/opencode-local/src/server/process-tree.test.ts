import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { stopLocalProcessTree } from "./process-tree.js";

const STUBBORN_CHILD = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log(process.pid);';
const PARENT = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(STUBBORN_CHILD)}], { stdio: "inherit" }); setInterval(() => {}, 1000);`;

describe("stopLocalProcessTree", () => {
  let parent: ChildProcess | null = null;
  let childPid: number | null = null;

  afterEach(() => {
    for (const pid of [parent?.pid, childPid]) {
      if (!pid) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        continue;
      }
    }
    parent = null;
    childPid = null;
  });

  it.each([
    ["does not lead a process group", false],
    ["leads a process group", true],
  ])("stops a command that %s and its child that ignores SIGTERM", async (_name, detached) => {
    const running = spawn(process.execPath, ["-e", PARENT], { detached, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    parent = running;
    const treeClosed = once(running, "close");
    const [output] = await once(running.stdout!, "data");
    childPid = Number(String(output).trim());
    expect(childPid).toBeGreaterThan(0);

    expect(await stopLocalProcessTree(running.pid!, 500)).toBe(true);
    await treeClosed;
    expect(running.exitCode !== null || running.signalCode !== null).toBe(true);
  }, 20_000);
});
