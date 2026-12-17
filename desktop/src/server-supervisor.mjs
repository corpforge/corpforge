import { fork, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "localhost"]);

/** URL the shell window should load for a server listening on host:port. */
export function localUrlFor(host, listenPort) {
  const target = WILDCARD_HOSTS.has(host ?? "") ? "127.0.0.1" : host;
  return `http://${target.includes(":") && !target.startsWith("[") ? `[${target}]` : target}:${listenPort}`;
}

/** True when a CorpForge server answers its health route at `baseUrl`. */
export async function probeServer(baseUrl, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  try {
    const response = await fetchImpl(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const body = await response.json();
    return typeof body === "object" && body !== null && "status" in body;
  } catch {
    return false;
  }
}

/**
 * True when `GET /` at `baseUrl` serves the board UI: a successful HTML
 * answer. A server in API-only mode answers 404 there ("Cannot GET /").
 */
export async function probeUi(baseUrl, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  try {
    const response = await fetchImpl(`${baseUrl}/`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    return /^text\/html\b/i.test(response.headers.get("content-type") ?? "");
  } catch {
    return false;
  }
}

function killProcessTree(child) {
  if (process.platform === "win32" && child.pid) {
    // The server owns grandchildren (embedded PostgreSQL, agent CLIs) that a
    // plain kill would leave running on Windows.
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  child.kill("SIGKILL");
}

/** Error code of a start that gave up because the server showed no progress. */
export const STARTUP_STALLED = "STARTUP_STALLED";

// The host's heartbeat pipe: stdio slot 4, after stdin, stdout, stderr and IPC.
const HEARTBEAT_FD = 4;

const PHASE_DESCRIPTIONS = {
  loading: "loading its code",
  starting: "starting",
};

/**
 * Starts the CorpForge server in a child Node process, or attaches to one that
 * is already running at the expected URL. `start()` resolves to
 * `{ url, owned, ui }`, where `ui` is false for an attached server that serves
 * no board UI. Only a server this supervisor started is stopped by `stop()`.
 *
 * A start can be slow: on a first launch an antivirus may scan every file the
 * server imports. So it fails only when the server shows no progress for
 * `stallTimeoutMs` (with error code STARTUP_STALLED), or at the overall limit
 * `startTimeoutMs`. Progress is a log line, a new phase, or a heartbeat in
 * which the host spent at least `minBusyCpuShare` of the elapsed time on CPU.
 */
export function createServerSupervisor({
  config,
  hostScript,
  onLog = () => {},
  onProgress = () => {},
  onUnexpectedExit = () => {},
  forkImpl = fork,
  fetchImpl = fetch,
  killTree = killProcessTree,
  stallTimeoutMs = 300_000,
  startTimeoutMs = 1_800_000,
  minBusyCpuShare = 0.01,
  stopTimeoutMs = 90_000,
}) {
  let child = null;
  let exited = null;
  let stopRequested = false;

  async function start() {
    if (await probeServer(config.expectedUrl, { fetchImpl })) {
      return { url: config.expectedUrl, owned: false, ui: await probeUi(config.expectedUrl, { fetchImpl }) };
    }
    if (!config.serverMode) {
      throw new Error(
        `No CorpForge server found under ${config.repoRoot}. Install dependencies there or set CORPFORGE_DESKTOP_REPO_ROOT.`,
      );
    }

    child = forkImpl(hostScript, [], {
      execPath: config.nodePath,
      execArgv: config.tsxLoader ? ["--import", pathToFileURL(config.tsxLoader).href] : [],
      // Same working directory as `pnpm dev:server`, so config discovery
      // behaves the same way under the shell.
      cwd: path.join(config.repoRoot, "server"),
      env: {
        ...config.serverEnv,
        CORPFORGE_DESKTOP_SERVER_ENTRY: config.serverEntry,
        CORPFORGE_DESKTOP_HEARTBEAT_FD: String(HEARTBEAT_FD),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc", "pipe"],
      windowsHide: true,
    });
    let noteProgress = () => {};
    let noteHeartbeat = () => {};
    // A host stuck before the server boots may never read a shutdown request,
    // and has nothing to close in order, so it is killed instead.
    let killOnFailure = false;
    const handleOutput = (chunk) => {
      noteProgress();
      onLog(chunk.toString());
    };
    child.stdout?.on("data", handleOutput);
    child.stderr?.on("data", handleOutput);
    let heartbeatBuffer = "";
    child.stdio?.[HEARTBEAT_FD]?.on("data", (chunk) => {
      const lines = (heartbeatBuffer + chunk.toString()).split("\n");
      heartbeatBuffer = lines.pop() ?? "";
      for (const line of lines) {
        try {
          noteHeartbeat(JSON.parse(line));
        } catch {
          // A malformed line is not progress.
        }
      }
    });
    exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));

    const ready = new Promise((resolve, reject) => {
      let phase = null;
      let lastBeat = null;
      let stallTimer;
      const overallTimer = setTimeout(
        () => fail(new Error(`The server did not become ready within ${Math.round(startTimeoutMs / 1000)}s.`)),
        startTimeoutMs,
      );
      const armStallTimer = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          const doing = PHASE_DESCRIPTIONS[phase] ?? "launching";
          const error = new Error(
            `The server made no progress for ${Math.round(stallTimeoutMs / 1000)}s while ${doing}.`,
          );
          error.code = STARTUP_STALLED;
          killOnFailure = phase !== "starting";
          fail(error);
        }, stallTimeoutMs);
      };
      const settle = () => {
        clearTimeout(overallTimer);
        clearTimeout(stallTimer);
        noteProgress = () => {};
        noteHeartbeat = () => {};
      };
      const fail = (error) => {
        settle();
        reject(error);
      };
      noteProgress = armStallTimer;
      noteHeartbeat = ({ cpuMicros }) => {
        if (typeof cpuMicros !== "number") return;
        const now = Date.now();
        if (lastBeat && (cpuMicros - lastBeat.cpuMicros) / 1000 >= minBusyCpuShare * (now - lastBeat.at)) {
          armStallTimer();
        }
        lastBeat = { cpuMicros, at: now };
      };
      armStallTimer();

      child.once("error", (error) => {
        fail(new Error(`Could not launch Node (${config.nodePath}): ${error.message}`));
      });
      child.on("message", (message) => {
        if (message?.type === "ready") {
          settle();
          // An owned server always serves the UI: the config turns on the
          // Vite middleware when no built UI exists.
          resolve({ url: localUrlFor(message.host, message.listenPort), owned: true, ui: true });
        } else if (message?.type === "error") {
          fail(new Error(message.message));
        } else if (message?.type === "progress" && message.phase !== phase) {
          phase = message.phase;
          noteProgress();
          onProgress({ phase });
        }
      });
      void exited.then(({ code, signal }) => {
        fail(new Error(`The server process exited during startup (code ${code ?? "none"}, signal ${signal ?? "none"}).`));
      });
    });

    try {
      const result = await ready;
      void exited.then((status) => {
        if (!stopRequested) onUnexpectedExit(status);
      });
      return result;
    } catch (error) {
      await stop({ kill: killOnFailure });
      throw error;
    }
  }

  async function stop({ kill = false } = {}) {
    if (!child || !exited) return;
    stopRequested = true;
    const running = child;
    if (running.exitCode === null && running.signalCode === null) {
      if (running.connected && !kill) running.send({ type: "shutdown" });
      else killTree(running);
      let timer;
      const timedOut = new Promise((resolve) => {
        timer = setTimeout(() => resolve(true), stopTimeoutMs);
      });
      if (await Promise.race([exited.then(() => false), timedOut])) {
        killTree(running);
        await exited;
      }
      clearTimeout(timer);
    }
    child = null;
  }

  return { start, stop, isOwned: () => child !== null };
}
