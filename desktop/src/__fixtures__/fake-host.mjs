// Stand-in for server-host.mjs that speaks the same IPC protocol.
import { writeSync } from "node:fs";
import http from "node:http";

function beat(cpuMicros) {
  writeSync(Number(process.env.CORPFORGE_DESKTOP_HEARTBEAT_FD), `${JSON.stringify({ cpuMicros })}\n`);
}

const mode = process.env.FAKE_HOST_MODE ?? "ready";
if (mode === "database-process") {
  process.send({ type: "database-process", pid: Number(process.env.CORPFORGE_DESKTOP_PREVIOUS_DATABASE_PID || 4000) + 1 });
}

if (mode === "error") {
  process.send({ type: "error", message: "boom" });
  process.exit(1);
} else if (mode === "error-memory") {
  process.send({ type: "error", message: "database did not start", code: "EMBEDDED_POSTGRES_OUT_OF_MEMORY" });
  process.exit(1);
} else if (mode === "crash") {
  process.exit(7);
} else if (mode === "stuck" || mode === "idle-beats" || mode === "chatty-forever") {
  // Never becomes ready. "stuck" sends nothing; "idle-beats" sends heartbeats
  // without spending CPU; "chatty-forever" keeps writing log lines.
  setInterval(() => {
    if (mode === "idle-beats") beat(1000);
    if (mode === "chatty-forever") console.log("still working");
  }, 50);
  // Like server-host.mjs, a host that is still booting exits on shutdown,
  // unless its main thread is blocked ("stuck" stands in for that).
  process.on("message", (message) => {
    if (message?.type === "shutdown" && mode !== "stuck") process.exit(0);
  });
} else if (mode === "slow-busy" || mode === "slow-chatty") {
  // Takes longer than the stall timeout the test sets, but keeps showing
  // progress: CPU in heartbeats, or log lines.
  let cpuMicros = 0;
  if (mode === "slow-busy") process.send({ type: "progress", phase: "loading" });
  const timer = setInterval(() => {
    cpuMicros += 40_000;
    if (mode === "slow-busy") beat(cpuMicros);
    else console.log("loading...");
  }, 50);
  setTimeout(() => {
    clearInterval(timer);
    if (mode === "slow-busy") process.send({ type: "progress", phase: "starting" });
    const server = http.createServer((_req, res) => res.end());
    server.listen(0, "127.0.0.1", () => {
      process.send({ type: "ready", host: "127.0.0.1", listenPort: server.address().port, apiUrl: "ignored" });
    });
    process.on("message", (message) => {
      if (message?.type === "shutdown") server.close(() => process.exit(0));
    });
  }, 900);
} else {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    // "api-only" mimics a server with no built UI and no Vite middleware.
    if (req.url === "/" && mode !== "api-only") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>CorpForge</title>");
      return;
    }
    res.writeHead(404, { "content-type": "text/html; charset=utf-8" }).end("<pre>Cannot GET /</pre>");
  });
  server.listen(0, "127.0.0.1", () => {
    process.send({ type: "ready", host: "127.0.0.1", listenPort: server.address().port, apiUrl: "ignored" });
  });
  process.on("message", (message) => {
    if (message?.type !== "shutdown") return;
    if (mode === "ignore-shutdown" || mode === "crash-after-ready") return;
    server.close(() => process.exit(0));
  });
  if (mode === "crash-after-ready") setTimeout(() => process.exit(3), 200);
  if (mode === "exit-zero-after-ready") setTimeout(() => process.exit(0), 200);
  if (mode === "database-waiting" || mode === "database-recovered" || mode === "database-failed") {
    setTimeout(() => {
      process.send({ type: "database", status: { state: "waiting_for_memory", attempt: 1, nextAttemptAt: 1000 } });
      if (mode === "database-recovered") process.send({ type: "database", status: { state: "recovered" } });
      if (mode === "database-failed") process.send({ type: "database", status: { state: "failed", message: "damaged data" } });
      setTimeout(() => process.exit(1), 50);
    }, 200);
  }
}
