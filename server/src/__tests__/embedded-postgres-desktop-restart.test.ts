import { fork, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { createServerSupervisor } from "../../../desktop/src/server-supervisor.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const databaseRequire = createRequire(path.join(repoRoot, "packages", "db", "package.json"));
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 120_000);

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function postgresBinary() {
  const root = path.join(path.dirname(databaseRequire.resolve("embedded-postgres")), "..", "..", "@embedded-postgres");
  const [platform] = readdirSync(root).filter((name) => name.endsWith(`-${process.arch}`));
  return path.join(root, platform!, "native", "bin", process.platform === "win32" ? "postgres.exe" : "postgres");
}

it("supervises PostgreSQL again after only the server dies, and closes it", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "pg-desk-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const dataDir = path.join(home, "instances", "handover", "db");
  const started = new Set<number>();
  cleanups.push(async () => {
    for (const pid of started) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    await vi.waitFor(() => expect([...started].filter(isAlive)).toEqual([]), { timeout: 20_000 });
  });
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:CORPFORGE_|DATABASE_|VITEST|NODE_ENV$|PORT$)/.test(name)));
  const serverEnv = {
    ...inherited,
    CORPFORGE_HOME: home,
    CORPFORGE_INSTANCE_ID: "handover",
    CORPFORGE_CONFIG: path.join(home, "config.json"),
    HOST: "127.0.0.1",
    PORT: String(await freePort()),
    SERVE_UI: "false",
    HEARTBEAT_SCHEDULER_ENABLED: "false",
    CORPFORGE_TELEMETRY_DISABLED: "1",
  };

  const startDesktopServer = async (previousDatabasePid: number | null) => {
    const databasePids: number[] = [];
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
      previousDatabasePid,
      forkImpl: (...args: Parameters<typeof fork>) => {
        const child = fork(...args);
        serverPid = child.pid!;
        return child;
      },
      onLog: (text: string) => {
        log = (log + text).slice(-6_000);
      },
      onDatabaseProcess: (pid: number) => {
        databasePids.push(pid);
        started.add(pid);
      },
      onUnexpectedExit: reportExit,
    });
    cleanups.push(() => supervisor.stop());
    await supervisor.start().catch((error: Error) => { throw new Error(`${error.message}\n${log}`); });
    return { supervisor, databasePids, serverPid, exited };
  };

  const first = await startDesktopServer(null);
  expect(first.databasePids).toHaveLength(1);
  process.kill(first.serverPid, "SIGKILL");
  await first.exited;

  if (process.platform === "win32") {
    appendFileSync(path.join(dataDir, "postgresql.conf"), "\nlc_messages = 'Spanish_Spain.1252'\n");
  }
  const orphan = await (async () => {
    const [pid] = first.databasePids;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    if (isAlive(pid!)) return pid!;
    rmSync(path.join(dataDir, "postmaster.pid"), { force: true });
    const child = spawn(postgresBinary(), ["-D", dataDir, "-p", String(await freePort()), "-c", "lc_messages=C"], {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    child.unref();
    started.add(child.pid!);
    await vi.waitFor(() => expect(readFileSync(path.join(dataDir, "postmaster.pid"), "utf8")).toMatch(/ready/), { timeout: 30_000 });
    return child.pid!;
  })();

  const stranger = await startDesktopServer(process.pid);
  expect(stranger.databasePids).toEqual([]);
  await stranger.supervisor.stop();
  expect(isAlive(orphan)).toBe(true);

  const second = await startDesktopServer(orphan);
  expect(isAlive(orphan)).toBe(false);
  expect(second.databasePids).toHaveLength(1);
  const [supervised] = second.databasePids;
  expect(readFileSync(path.join(dataDir, "postmaster.pid"), "utf8").split("\n")[0]?.trim()).toBe(String(supervised));

  process.kill(supervised!, "SIGKILL");
  await vi.waitFor(() => expect(second.databasePids).toHaveLength(2), { timeout: 60_000, interval: 100 });
  const recovered = second.databasePids[1]!;
  await vi.waitFor(() => expect(readFileSync(path.join(dataDir, "postmaster.pid"), "utf8")).toMatch(/ready/), { timeout: 30_000 });
  expect(isAlive(recovered)).toBe(true);

  await second.supervisor.stop();
  await vi.waitFor(() => expect(isAlive(recovered)).toBe(false), { timeout: 20_000 });
}, 360_000);
