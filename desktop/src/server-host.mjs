// Runs inside a plain Node process (not Electron) and owns the CorpForge
// server. The desktop shell talks to it over the child-process IPC channel:
//
//   host  -> shell   { type: "ready", listenPort, host, apiUrl }
//   host  -> shell   { type: "error", message }
//   host  -> shell   { type: "progress", phase }
//   shell -> host    { type: "shutdown" }
//
// Windows cannot deliver SIGTERM to a child, so an orderly stop has to be
// requested with a message. Losing the IPC channel (the shell died) also
// triggers an orderly stop, so the server never outlives the shell.
//
// Until it is ready, the host reports its phase ("loading" while it imports the
// server code, "starting" while the server boots), and a heartbeat with the CPU
// time the process has used. The shell uses both to tell a slow start, such as
// an antivirus scanning every file on a first launch, from one that is stuck.
//
// Importing the server blocks this thread, so the heartbeat comes from a worker
// thread and goes straight to its own pipe (CORPFORGE_DESKTOP_HEARTBEAT_FD) as
// one JSON line per beat: { "cpuMicros": n }.
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const entry = process.env.CORPFORGE_DESKTOP_SERVER_ENTRY;
const heartbeatFd = Number.parseInt(process.env.CORPFORGE_DESKTOP_HEARTBEAT_FD ?? "", 10);
const previousDatabasePid = Number.parseInt(process.env.CORPFORGE_DESKTOP_PREVIOUS_DATABASE_PID ?? "", 10);
delete process.env.CORPFORGE_DESKTOP_PREVIOUS_DATABASE_PID;
const HEARTBEAT_MS = 5000;
const HEARTBEAT_SOURCE = `
const { writeSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
function beat() {
  const usage = process.resourceUsage();
  try {
    writeSync(workerData.fd, JSON.stringify({ cpuMicros: usage.userCPUTime + usage.systemCPUTime }) + "\\n");
  } catch {}
}
beat();
setInterval(beat, workerData.intervalMs);
`;

function send(message) {
  if (process.connected) process.send(message);
}

let started = null;
let stopping = null;

function startHeartbeat() {
  if (!Number.isInteger(heartbeatFd)) return null;
  const worker = new Worker(HEARTBEAT_SOURCE, { eval: true, workerData: { fd: heartbeatFd, intervalMs: HEARTBEAT_MS } });
  worker.unref();
  worker.on("error", (error) => console.error("[desktop-host] heartbeat stopped", error));
  return worker;
}

function stop() {
  stopping ??= (async () => {
    try {
      if (started) await started.shutdown("SIGTERM");
      process.exit(0);
    } catch (error) {
      console.error("[desktop-host] orderly shutdown failed", error);
      process.exit(1);
    }
  })();
  return stopping;
}

process.on("message", (message) => {
  if (message?.type === "shutdown") void stop();
});
process.on("disconnect", () => void stop());

const heartbeat = startHeartbeat();
send({ type: "progress", phase: "loading" });

try {
  if (!entry) throw new Error("CORPFORGE_DESKTOP_SERVER_ENTRY is not set");
  console.log(`[desktop-host] loading server code from ${entry}`);
  const loadStartedAt = performance.now();
  const serverModule = await import(pathToFileURL(entry).href);
  console.log(`[desktop-host] server code loaded in ${((performance.now() - loadStartedAt) / 1000).toFixed(1)}s`);
  send({ type: "progress", phase: "starting" });
  started = await serverModule.startServer({
    onDatabaseStatus: (status) => send({ type: "database", status }),
    onDatabaseProcess: (pid) => send({ type: "database-process", pid }),
    previousDatabasePid: Number.isInteger(previousDatabasePid) ? previousDatabasePid : null,
  });
  void heartbeat?.terminate();
  if (stopping) {
    // A stop request arrived while the server was still booting.
    await started.shutdown("SIGTERM");
    process.exit(0);
  }
  send({
    type: "ready",
    listenPort: started.listenPort,
    host: started.host,
    apiUrl: started.apiUrl,
  });
} catch (error) {
  void heartbeat?.terminate();
  console.error("[desktop-host] server failed to start", error);
  send({ type: "error", message: error instanceof Error ? error.message : String(error), code: error?.code });
  process.exit(1);
}
