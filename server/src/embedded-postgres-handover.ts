import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { embeddedPostgresOwnerPort } from "./embedded-postgres-owner.js";
import type { SupervisedEmbeddedPostgres } from "./embedded-postgres-supervisor.js";

const POLL_MS = 200;
const REPLACEMENT_WAIT_MS = 90_000;

type Options = {
  dataDir: string;
  previousPid: number | null;
  stop: (target: { dataDir: string; pid: number }) => Promise<boolean>;
  log: { info(fields: object, message: string): void; warn(fields: object, message: string): void };
  reachableWithinMs?: number;
};

export interface EmbeddedPostgresUse {
  settled(): void;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function otherLiveUsers(usersDir: string): Array<{ pid: number; state: string }> {
  return readdirSync(usersDir).flatMap((name) => {
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return [];
    const file = path.join(usersDir, name);
    if (!isAlive(pid)) {
      rmSync(file, { force: true });
      return [];
    }
    try {
      return [{ pid, state: readFileSync(file, "utf8") }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
}

function readOwnerPort(dataDir: string, pid: number): number | null {
  try {
    return embeddedPostgresOwnerPort(readFileSync(path.join(dataDir, "postmaster.pid"), "utf8"), dataDir, pid);
  } catch {
    return null;
  }
}

function acceptsConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (reachable: boolean) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(1_000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) return false;
    await delay(POLL_MS);
  }
  return true;
}

export async function claimEmbeddedPostgres(options: Options): Promise<EmbeddedPostgresUse> {
  const { dataDir, previousPid, log } = options;
  const usersDir = `${dataDir}.users`;
  const ownFile = path.join(usersDir, String(process.pid));
  const write = (state: "using" | "replacing") => writeFileSync(ownFile, state);
  const canReplace = previousPid !== null && isAlive(previousPid) && readOwnerPort(dataDir, previousPid) !== null;

  try {
    mkdirSync(usersDir, { recursive: true });
    write(canReplace ? "replacing" : "using");
  } catch (err) {
    log.warn({ err, usersDir }, "Could not record the use of embedded PostgreSQL; a running one will not be replaced");
    return { settled: () => {} };
  }
  process.once("exit", () => rmSync(ownFile, { force: true }));

  if (!canReplace) {
    await waitUntil(() => !otherLiveUsers(usersDir).some(({ state }) => state === "replacing"), REPLACEMENT_WAIT_MS);
    return { settled: () => {} };
  }

  const reachable = await waitUntil(() => {
    const port = readOwnerPort(dataDir, previousPid);
    return port !== null && acceptsConnections(port);
  }, options.reachableWithinMs ?? 10_000);
  const users = otherLiveUsers(usersDir);
  if (!reachable || users.length > 0 || readOwnerPort(dataDir, previousPid) === null) {
    log.warn({ pid: previousPid, reachable, users: users.map(({ pid }) => pid) },
      "Not replacing the embedded PostgreSQL of the previous server");
  } else {
    log.info({ pid: previousPid }, "Stopping the embedded PostgreSQL that the previous server left behind");
    if (!(await options.stop({ dataDir, pid: previousPid }))) {
      log.warn({ pid: previousPid }, "The embedded PostgreSQL of the previous server did not stop in time");
    }
  }
  return { settled: () => write("using") };
}

export function reportEmbeddedPostgresProcess(
  instance: SupervisedEmbeddedPostgres,
  onProcess: (pid: number) => void,
): void {
  let current = instance.process;
  Object.defineProperty(instance, "process", {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (child: SupervisedEmbeddedPostgres["process"]) => {
      current = child;
      if (child?.pid) onProcess(child.pid);
    },
  });
}
