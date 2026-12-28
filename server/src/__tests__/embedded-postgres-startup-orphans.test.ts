import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadWithoutEmbeddedPostgresExitHooks, prepareEmbeddedPostgresNativeRuntime } from "@corpforge/db";
import { afterEach, expect, it, vi } from "vitest";
import { stopOrphanedPostgresChildrenInDirectory } from "../embedded-postgres-orphans.js";
import { denyMemoryReads, isAlive, postgresChildPid, suspendProcess } from "./helpers/windows-postgres.js";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 60_000);

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function createCluster(name: string) {
  const dataDir = await mkdtemp(path.join(tmpdir(), name));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const { default: EmbeddedPostgres } = await loadWithoutEmbeddedPostgresExitHooks(() => import("embedded-postgres"));
  await prepareEmbeddedPostgresNativeRuntime();
  const port = await freePort();
  const start = async (initialise = false) => {
    const instance = new EmbeddedPostgres({
      databaseDir: dataDir, user: "corpforge", password: "corpforge", port, persistent: true,
      initdbFlags: ["--encoding=UTF8", "--locale=C", "--lc-messages=C"],
      onLog: () => undefined, onError: () => undefined,
    });
    if (initialise) await instance.initialise();
    await instance.start();
    const postmasterPid = (instance as unknown as { process: { pid: number } }).process.pid;
    cleanups.push(() => instance.stop());
    return { postmasterPid };
  };
  const crashLeavingChild = async () => {
    const { postmasterPid } = await start(true);
    const orphanPid = await postgresChildPid(postmasterPid, "checkpointer");
    await suspendProcess(orphanPid);
    cleanups.push(() => { if (isAlive(orphanPid)) process.kill(orphanPid, "SIGKILL"); });
    process.kill(postmasterPid, "SIGKILL");
    await vi.waitFor(() => expect(isAlive(postmasterPid)).toBe(false), { timeout: 10_000 });
    await rm(path.join(dataDir, "postmaster.pid"), { force: true });
    return orphanPid;
  };
  return { dataDir, start, crashLeavingChild };
}

it.runIf(process.platform === "win32")("stops only the processes left behind in its own data directory", async () => {
  const own = await createCluster("pg own's-");
  const other = await createCluster("pg own's-");
  const ownOrphan = await own.crashLeavingChild();
  const otherOrphan = await other.crashLeavingChild();

  const { stopped, unreadable } = await stopOrphanedPostgresChildrenInDirectory(own.dataDir);
  expect(stopped).toContain(ownOrphan);
  expect(unreadable).not.toContain(otherOrphan);
  expect(isAlive(ownOrphan)).toBe(false);
  expect(isAlive(otherOrphan)).toBe(true);

  const { postmasterPid } = await own.start();
  const checkpointer = await postgresChildPid(postmasterPid, "checkpointer");
  expect((await stopOrphanedPostgresChildrenInDirectory(own.dataDir)).stopped).toEqual([]);
  expect(isAlive(checkpointer)).toBe(true);
  expect(isAlive(otherOrphan)).toBe(true);
}, 120_000);

it.runIf(process.platform === "win32")("reports a process whose directory it cannot read and still stops its own", async () => {
  const own = await createCluster("pg-own-");
  const other = await createCluster("pg-unreadable-");
  const ownOrphan = await own.crashLeavingChild();
  const unreadableOrphan = await other.crashLeavingChild();
  await denyMemoryReads(unreadableOrphan);

  const { stopped, unreadable } = await stopOrphanedPostgresChildrenInDirectory(own.dataDir);

  expect(stopped).toContain(ownOrphan);
  expect(stopped).not.toContain(unreadableOrphan);
  expect(unreadable).toContain(unreadableOrphan);
  expect(isAlive(unreadableOrphan)).toBe(true);
}, 120_000);
