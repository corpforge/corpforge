import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const host = path.join(path.dirname(fileURLToPath(import.meta.url)), "server-host.mjs");

async function shutdownArguments(end) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "server-host-"));
  try {
    const entry = path.join(directory, "entry.mjs");
    const report = path.join(directory, "shutdown.json");
    await writeFile(entry, `
      import { writeFileSync } from "node:fs";
      export async function startServer() {
        return { listenPort: 1, host: "127.0.0.1", apiUrl: "http://127.0.0.1:1",
          shutdown: async (...args) => writeFileSync(${JSON.stringify(report)}, JSON.stringify(args)) };
      }
    `);
    const child = fork(host, [], { silent: true, env: { ...process.env, CORPFORGE_DESKTOP_SERVER_ENTRY: entry,
      CORPFORGE_DESKTOP_HEARTBEAT_FD: "" } });
    const exited = once(child, "exit");
    await new Promise((resolve, reject) => {
      child.on("message", (message) => {
        if (message.type === "ready") resolve();
        if (message.type === "error") reject(new Error(message.message));
      });
      child.once("exit", (code) => reject(new Error(`The host exited before it was ready (code ${code}).`)));
    });
    end(child);
    const [code] = await exited;
    assert.equal(code, 0);
    return JSON.parse(await readFile(report, "utf8"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a shutdown message carries its cause to the server", async () => {
  for (const cause of ["requested", "server_error"]) {
    assert.deepEqual(await shutdownArguments((child) => child.send({ type: "shutdown", cause })), ["SIGTERM", cause]);
  }
});

test("a shutdown message with no cause or an unknown one is not a requested shutdown", async () => {
  for (const message of [{ type: "shutdown" }, { type: "shutdown", cause: "something_new" }]) {
    assert.deepEqual(await shutdownArguments((child) => child.send(message)), ["SIGTERM", null]);
  }
});

test("losing the desktop application is not a requested shutdown", async () => {
  assert.deepEqual(await shutdownArguments((child) => child.disconnect()), ["SIGTERM", "host_lost"]);
});
