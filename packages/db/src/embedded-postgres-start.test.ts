import type { ChildProcess, spawn as spawnProcess } from "node:child_process";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm, unlink } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyEmbeddedPostgresFailure, createEmbeddedPostgresLogBuffer } from "./embedded-postgres-error.js";
import { loadWithoutEmbeddedPostgresExitHooks } from "./embedded-postgres-lifecycle.js";

type Instance = {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  process?: ChildProcess;
};

const childProcess = createRequire(import.meta.url)("node:child_process") as { spawn: typeof spawnProcess };
const realSpawn = childProcess.spawn;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  childProcess.spawn = realSpawn;
  syncBuiltinESMExports();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

async function createInstance() {
  const { default: EmbeddedPostgres } = await loadWithoutEmbeddedPostgresExitHooks(() => import("embedded-postgres"));
  const databaseDir = mkdtempSync(path.join(os.tmpdir(), "corpforge-pg-start-"));
  cleanups.push(() => rm(databaseDir, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }));
  const logs = createEmbeddedPostgresLogBuffer(120);
  const instance = new (EmbeddedPostgres as unknown as new (options: object) => Instance)({
    databaseDir,
    user: "corpforge",
    password: "corpforge",
    port: await freePort(),
    persistent: true,
    onLog: logs.append,
    onError: logs.append,
  });
  return { instance, databaseDir, logs };
}

function runInsteadOfPostgres(script: string) {
  childProcess.spawn = ((_command: string, _args: string[], options: object) =>
    realSpawn(process.execPath, ["-e", script], options)) as typeof spawnProcess;
  syncBuiltinESMExports();
}

async function outcomeOf(started: Promise<void>, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    started.then(() => "started", () => "failed"),
    new Promise<string>((resolve) => { timer = setTimeout(() => resolve("hung"), timeoutMs); }),
  ]);
  clearTimeout(timer);
  return outcome;
}

const holdingRestoreScript = (holdFile: string) => `
  const deadline = Date.now() + 20_000;
  setInterval(() => {
    if (Date.now() > deadline || !require("node:fs").existsSync(${JSON.stringify(holdFile)})) process.exit(1);
  }, 50);
`;

const survivorScript = (lateLine: string, lifetimeMs: number) => `
  setTimeout(() => process.stderr.write(${JSON.stringify(`${lateLine}\n`)}), 250);
  setTimeout(() => process.exit(), ${lifetimeMs});
`;

const exitLeavingSurvivor = (lateLine: string, exitCode: number) => `
  const { spawn } = require("node:child_process");
  const survivor = spawn(process.execPath, ["-e", ${JSON.stringify(survivorScript(lateLine, 15_000))}], {
    detached: true, stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
  });
  survivor.once("spawn", () => {
    process.stderr.write("survivor pid " + survivor.pid + "\\n");
    process.exitCode = ${exitCode};
    survivor.unref();
  });
`;

function stopSurvivorAfterTest(logs: { getRecentLogs(): string[] }) {
  cleanups.push(() => {
    const pid = Number(/survivor pid (\d+)/.exec(logs.getRecentLogs().join("\n"))?.[1]);
    if (pid > 0) {
      try { process.kill(pid, "SIGKILL"); } catch { return; }
    }
  });
}

describe("embedded postgres start", () => {
  it("fails when PostgreSQL dies before it is ready and one of its children survives", async () => {
    const { instance, databaseDir, logs } = await createInstance();
    await instance.initialise();
    const holdFile = path.join(databaseDir, "hold-restore");
    const restoreScript = path.join(databaseDir, "restore.cjs");
    writeFileSync(holdFile, "");
    writeFileSync(restoreScript, holdingRestoreScript(holdFile));
    cleanups.push(() => unlink(holdFile));
    const restoreCommand = `"${process.execPath}" "${restoreScript}"`.replaceAll("\\", "/");
    appendFileSync(path.join(databaseDir, "postgresql.conf"), `\nrestore_command = '${restoreCommand}'\n`);
    writeFileSync(path.join(databaseDir, "recovery.signal"), "");

    const started = instance.start();
    started.catch(() => undefined);
    cleanups.push(() => instance.process?.kill("SIGKILL"));
    await expect.poll(() => logs.getRecentLogs().join("\n"), { timeout: 20_000 }).toContain("database system was shut down");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    instance.process!.kill("SIGKILL");

    expect(await outcomeOf(started, 8_000)).toBe("failed");
    expect(logs.getRecentLogs().join("\n")).not.toContain("ready to accept connections");
  }, 90_000);

  it("keeps the last log lines and the exit code that identify a memory shortage", async () => {
    const { instance, logs } = await createInstance();
    stopSurvivorAfterTest(logs);
    runInsteadOfPostgres(exitLeavingSurvivor("FATAL:  could not create shared memory segment: error code 1455", 3));

    expect(await outcomeOf(instance.start(), 8_000)).toBe("failed");
    expect(instance.process?.exitCode).toBe(3);
    expect(classifyEmbeddedPostgresFailure({
      error: undefined, logs: logs.getRecentLogs(), exitCode: instance.process?.exitCode,
    })).toBe("out_of_memory");
    expect(instance.process?.stderr?.destroyed).toBe(true);
  }, 30_000);

  it("does not report a server as started when its ready message arrives after it exited", async () => {
    const { instance, logs } = await createInstance();
    stopSurvivorAfterTest(logs);
    runInsteadOfPostgres(exitLeavingSurvivor("LOG:  database system is ready to accept connections", 1));

    expect(await outcomeOf(instance.start(), 8_000)).toBe("failed");
  }, 30_000);
});
