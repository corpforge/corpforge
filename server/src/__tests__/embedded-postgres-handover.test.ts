import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimEmbeddedPostgres, reportEmbeddedPostgresProcess } from "../embedded-postgres-handover.js";
import type { SupervisedEmbeddedPostgres } from "../embedded-postgres-supervisor.js";

let root: string;
let dataDir: string;
let port: number;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "pg-claim-"));
  dataDir = path.join(root, "db");
  mkdirSync(dataDir);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const listener = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  port = (listener.address() as AddressInfo).port;
  cleanups.push(() => new Promise((resolve) => listener.close(resolve)));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function liveProcess() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  return child.pid!;
}

function writePidFile(pid: number, directory = dataDir) {
  writeFileSync(path.join(dataDir, "postmaster.pid"), [pid, directory, 1, port, "", "127.0.0.1", "", "ready"].join("\n"));
}

function writeUser(pid: number, state = "using") {
  mkdirSync(`${dataDir}.users`, { recursive: true });
  writeFileSync(path.join(`${dataDir}.users`, String(pid)), state);
}

function claim(previousPid: number | null, overrides = {}) {
  const stop = vi.fn(async () => true);
  const log = { info: vi.fn(), warn: vi.fn() };
  return claimEmbeddedPostgres({ dataDir, previousPid, stop, log, reachableWithinMs: 200, ...overrides })
    .then((use) => ({ use, stop, log }));
}

describe("claimEmbeddedPostgres", () => {
  it("stops the PostgreSQL that the previous server left behind", async () => {
    const pid = liveProcess();
    writePidFile(pid);
    const { stop } = await claim(pid);
    expect(stop).toHaveBeenCalledExactlyOnceWith({ dataDir, pid });
  });

  it("does not stop a PostgreSQL with another PID", async () => {
    writePidFile(liveProcess());
    expect((await claim(liveProcess())).stop).not.toHaveBeenCalled();
    expect((await claim(null)).stop).not.toHaveBeenCalled();
  });

  it("does not stop a PostgreSQL with another data directory", async () => {
    const pid = liveProcess();
    writePidFile(pid, path.join(root, "other"));
    expect((await claim(pid)).stop).not.toHaveBeenCalled();
  });

  it("does not stop a PostgreSQL that another live server uses", async () => {
    const pid = liveProcess();
    writePidFile(pid);
    writeUser(liveProcess());
    expect((await claim(pid)).stop).not.toHaveBeenCalled();
  });

  it("does not stop a process that took the PID of a dead PostgreSQL", async () => {
    const pid = liveProcess();
    port = 1;
    writePidFile(pid);
    expect((await claim(pid)).stop).not.toHaveBeenCalled();
  });

  it("forgets a server that is dead", async () => {
    const pid = liveProcess();
    writePidFile(pid);
    writeUser(2 ** 30);
    expect((await claim(pid)).stop).toHaveBeenCalledOnce();
    expect(readdirSync(`${dataDir}.users`)).toEqual([String(process.pid)]);
  });

  it("waits while another server replaces PostgreSQL", async () => {
    const other = liveProcess();
    writeUser(other, "replacing");
    let done = false;
    const claimed = claim(null).then(() => { done = true; });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(done).toBe(false);
    writeUser(other, "using");
    await claimed;
  });

  it("tells other servers when the replacement ends", async () => {
    const pid = liveProcess();
    writePidFile(pid);
    const own = path.join(`${dataDir}.users`, String(process.pid));
    const { use } = await claim(pid);
    expect(readFileSync(own, "utf8")).toBe("replacing");
    use.settled();
    expect(readFileSync(own, "utf8")).toBe("using");
  });

  it("starts without a claim when it cannot write one", async () => {
    const pid = liveProcess();
    writePidFile(pid);
    writeFileSync(`${dataDir}.users`, "not a directory");
    const { use, stop, log } = await claim(pid);
    use.settled();
    expect(stop).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(existsSync(`${dataDir}.users`)).toBe(true);
  });
});

it("reports a PostgreSQL process as soon as it exists", () => {
  const instance = {} as SupervisedEmbeddedPostgres;
  const onProcess = vi.fn();
  reportEmbeddedPostgresProcess(instance, onProcess);
  const child = { pid: 41, once: vi.fn() };
  instance.process = child;
  expect(onProcess).toHaveBeenCalledExactlyOnceWith(41);
  expect(instance.process).toBe(child);
  instance.process = undefined;
  expect(onProcess).toHaveBeenCalledOnce();
});
