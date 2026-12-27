import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  classifyEmbeddedPostgresFailure,
  createEmbeddedPostgresLogBuffer,
  loadWithoutEmbeddedPostgresExitHooks,
  prepareEmbeddedPostgresNativeRuntime,
} from "@corpforge/db";
import { afterEach, expect, it, vi } from "vitest";
import { stopOrphanedPostgresChildren } from "../embedded-postgres-orphans.js";
import { createEmbeddedPostgresSupervisor, type SupervisedEmbeddedPostgres } from "../embedded-postgres-supervisor.js";

type Client = { connect(): Promise<unknown>; end(): Promise<void>; query(text: string): Promise<{ rows: unknown[] }> };
type RealInstance = SupervisedEmbeddedPostgres & {
  initialise(): Promise<void>;
  getPgClient(database: string, host: string): Client;
  process?: { pid?: number };
};

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function suspendProcess(pid: number) {
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference = 'Stop'",
    "$native = Add-Type -PassThru -Namespace Test -Name Native -MemberDefinition '[DllImport(\"ntdll.dll\")] public static extern int NtSuspendProcess(IntPtr handle);'",
    `if ($native::NtSuspendProcess((Get-Process -Id ${pid}).Handle) -ne 0) { throw 'Could not suspend the process' }`,
  ].join("; ")], { windowsHide: true });
}

async function startSupervisedPostgres(simulatedFailures: number) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "pg-oom-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const port = await freePort();
  const { default: EmbeddedPostgres } = await loadWithoutEmbeddedPostgresExitHooks(() => import("embedded-postgres"));
  await prepareEmbeddedPostgresNativeRuntime();
  const createReal = () => {
    const logs = createEmbeddedPostgresLogBuffer(120);
    const instance = new EmbeddedPostgres({
      databaseDir: dataDir, user: "corpforge", password: "corpforge", port, persistent: true,
      initdbFlags: ["--encoding=UTF8", "--locale=C", "--lc-messages=C"],
      onLog: (message: unknown) => logs.append(message), onError: (message: unknown) => logs.append(message),
    });
    return Object.assign(instance, { recentLogs: () => logs.getRecentLogs() }) as unknown as RealInstance;
  };
  const query = async (text: string) => {
    const client = createReal().getPgClient("postgres", "127.0.0.1");
    await client.connect();
    try { return (await client.query(text)).rows; } finally { await client.end(); }
  };

  const initial = createReal();
  await initial.initialise();
  await initial.start();
  let failuresLeft = simulatedFailures;
  const onRestarted = vi.fn();
  const onRecoveryExhausted = vi.fn();
  const supervisor = createEmbeddedPostgresSupervisor({
    initialInstance: initial,
    createInstance: () => {
      if (failuresLeft === 0) return createReal();
      failuresLeft -= 1;
      return {
        start: () => Promise.reject(undefined),
        stop: async () => undefined,
        recentLogs: () => ["FATAL:  could not create shared memory segment: error code 1455"],
      };
    },
    classifyFailure: classifyEmbeddedPostgresFailure,
    memoryRetryDelaysMs: [500],
    stopOrphans: stopOrphanedPostgresChildren,
    onRestarted,
    onRecoveryExhausted,
  });
  cleanups.push(() => supervisor.shutdown());
  await query("create table kept as select 'before the crash' as value");

  return { postmasterPid: initial.process!.pid!, query, onRestarted, onRecoveryExhausted };
}

it("restores a killed PostgreSQL and its data after several simulated 1455 failures", async () => {
  const { postmasterPid, query, onRestarted, onRecoveryExhausted } = await startSupervisedPostgres(6);

  process.kill(postmasterPid, "SIGKILL");
  await vi.waitFor(() => expect(onRestarted).toHaveBeenCalledWith(7), { timeout: 45_000, interval: 100 });

  expect(onRecoveryExhausted).not.toHaveBeenCalled();
  expect(await query("select value from kept")).toEqual([{ value: "before the crash" }]);
}, 90_000);

it.runIf(process.platform === "win32")("restarts PostgreSQL when a child of the killed server never exits", async () => {
  const { postmasterPid, query, onRestarted, onRecoveryExhausted } = await startSupervisedPostgres(0);
  const [checkpointer] = await query("select pid from pg_stat_activity where backend_type = 'checkpointer'") as [{ pid: number }];
  expect(await stopOrphanedPostgresChildren([
    { pid: 2_147_483_647, exitedAt: Date.now() },
    { pid: postmasterPid, exitedAt: 1 },
  ])).toEqual([]);
  await suspendProcess(checkpointer.pid);

  process.kill(postmasterPid, "SIGKILL");
  await vi.waitFor(() => {
    expect(onRecoveryExhausted).not.toHaveBeenCalled();
    expect(onRestarted).toHaveBeenCalledWith(1);
  }, { timeout: 45_000, interval: 100 });

  expect(await query("select value from kept")).toEqual([{ value: "before the crash" }]);
}, 90_000);

it.runIf(process.platform === "win32")("does not touch a running PostgreSQL that has the process id of an exited one", async () => {
  const { postmasterPid, query, onRestarted } = await startSupervisedPostgres(0);
  const serverProcesses = () => query("select pid, backend_type from pg_stat_activity where backend_type not in ('client backend', 'autovacuum worker') order by pid");
  const before = await serverProcesses();
  expect(before).toContainEqual(expect.objectContaining({ backend_type: "checkpointer" }));

  expect(await stopOrphanedPostgresChildren([{ pid: postmasterPid, exitedAt: Date.now() + 60_000 }])).toEqual([]);

  expect(await serverProcesses()).toEqual(before);
  expect(onRestarted).not.toHaveBeenCalled();
}, 90_000);
