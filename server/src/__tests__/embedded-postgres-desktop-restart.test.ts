import { fork } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { createServerSupervisor } from "../../../desktop/src/server-supervisor.mjs";
import { isAlive, postgresChildPid, suspendProcess } from "./helpers/windows-postgres.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 120_000);

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

it.runIf(process.platform === "win32")("supervises PostgreSQL again after the server dies and leaves a PostgreSQL child behind, and closes it", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "pg-desk-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const dataDir = path.join(home, "instances", "restart", "db");
  const readyDatabasePid = () => {
    const lock = readFileSync(path.join(dataDir, "postmaster.pid"), "utf8");
    expect(lock).toMatch(/ready/);
    return Number(lock.split("\n")[0]);
  };
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:CORPFORGE_|DATABASE_|VITEST|NODE_ENV$|PORT$)/.test(name)));
  const serverEnv = {
    ...inherited,
    CORPFORGE_HOME: home,
    CORPFORGE_INSTANCE_ID: "restart",
    CORPFORGE_CONFIG: path.join(home, "config.json"),
    HOST: "127.0.0.1",
    PORT: String(await freePort()),
    SERVE_UI: "false",
    HEARTBEAT_SCHEDULER_ENABLED: "false",
    CORPFORGE_TELEMETRY_DISABLED: "1",
  };

  const startDesktopServer = async () => {
    let serverPid = 0;
    let log = "";
    let reportExit = () => {};
    const exited = new Promise<void>((resolve) => { reportExit = resolve; });
    const supervisor = createServerSupervisor({
      config: {
        repoRoot, serverMode: "source", serverEntry: path.join(repoRoot, "server", "src", "index.ts"),
        tsxLoader: path.join(repoRoot, "server", "node_modules", "tsx", "dist", "loader.mjs"), nodePath: process.execPath, expectedUrl: "http://127.0.0.1:9", serverEnv,
      },
      hostScript: path.join(repoRoot, "desktop", "src", "server-host.mjs"),
      forkImpl: ((...args: Parameters<typeof fork>) => {
        const child = fork(...args);
        serverPid = child.pid!;
        return child;
      }) as typeof fork,
      onLog: (...text: string[]) => {
        log = (log + text.join("")).slice(-6_000);
      },
      onUnexpectedExit: () => reportExit(),
    });
    cleanups.push(() => supervisor.stop());
    await supervisor.start().catch((error: Error) => { throw new Error(`${error.message}\n${log}`); });
    return { supervisor, serverPid, exited };
  };

  const first = await startDesktopServer();
  const firstDatabasePid = readyDatabasePid();
  const orphanPid = await postgresChildPid(firstDatabasePid, "checkpointer");
  await suspendProcess(orphanPid);
  cleanups.push(() => { if (isAlive(orphanPid)) process.kill(orphanPid, "SIGKILL"); });
  process.kill(first.serverPid, "SIGKILL");
  await first.exited;
  await vi.waitFor(() => expect(isAlive(firstDatabasePid)).toBe(false), { timeout: 20_000 });
  expect(isAlive(orphanPid)).toBe(true);
  appendFileSync(path.join(dataDir, "postgresql.conf"), "\nlc_messages = 'Spanish_Spain.1252'\n");

  const second = await startDesktopServer();
  expect(isAlive(orphanPid)).toBe(false);
  const supervised = readyDatabasePid();
  expect(isAlive(supervised)).toBe(true);

  process.kill(supervised, "SIGKILL");
  const recovered = await vi.waitFor(() => {
    const pid = readyDatabasePid();
    expect(pid).not.toBe(supervised);
    return pid;
  }, { timeout: 60_000, interval: 100 });
  expect(isAlive(recovered)).toBe(true);
  expect(isAlive(second.serverPid)).toBe(true);

  await second.supervisor.stop();
  await vi.waitFor(() => expect(isAlive(recovered)).toBe(false), { timeout: 20_000 });
}, 360_000);
