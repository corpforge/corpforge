import assert from "node:assert/strict";
import { fork } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServerSupervisor, localUrlFor, probeServer, probeUi } from "./server-supervisor.mjs";

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const fakeHost = path.join(srcDir, "__fixtures__", "fake-host.mjs");
// The supervisor runs the host from `<repoRoot>/server`, which exists here.
const repoRoot = path.join(srcDir, "..", "..");

function configFor(mode, overrides = {}) {
  return {
    repoRoot,
    serverMode: "dist",
    serverEntry: "unused",
    tsxLoader: null,
    nodePath: process.execPath,
    // Port 9 (discard) is never a CorpForge server, so the probe fails fast.
    expectedUrl: "http://127.0.0.1:9",
    serverEnv: { ...process.env, FAKE_HOST_MODE: mode },
    ...overrides,
  };
}

test("localUrlFor maps wildcard hosts to loopback", () => {
  assert.equal(localUrlFor("0.0.0.0", 3100), "http://127.0.0.1:3100");
  assert.equal(localUrlFor("localhost", 3100), "http://127.0.0.1:3100");
  assert.equal(localUrlFor("192.168.1.5", 3200), "http://192.168.1.5:3200");
  assert.equal(localUrlFor("::1", 3100), "http://[::1]:3100");
});

test("probeServer rejects answers that are not a CorpForge health payload", async () => {
  const notJson = async () => ({
    ok: true,
    json: async () => {
      throw new Error("not json");
    },
  });
  const failing = async () => ({ ok: false, json: async () => ({ status: "ok" }) });
  const healthy = async () => ({ ok: true, json: async () => ({ status: "ok" }) });
  assert.equal(await probeServer("http://x", { fetchImpl: notJson }), false);
  assert.equal(await probeServer("http://x", { fetchImpl: failing }), false);
  assert.equal(await probeServer("http://x", { fetchImpl: healthy }), true);
});

test("starts an owned server, reports its URL, and stops it on request", async () => {
  const supervisor = createServerSupervisor({ config: configFor("ready"), hostScript: fakeHost });
  const result = await supervisor.start();
  assert.equal(result.owned, true);
  assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await probeServer(result.url), true);
  assert.equal(supervisor.isOwned(), true);

  await supervisor.stop();
  assert.equal(supervisor.isOwned(), false);
  assert.equal(await probeServer(result.url), false);
});

test("attaches to a server that is already running and never stops it", async () => {
  const owner = createServerSupervisor({ config: configFor("ready"), hostScript: fakeHost });
  const running = await owner.start();
  try {
    const visitor = createServerSupervisor({
      config: configFor("ready", { expectedUrl: running.url }),
      hostScript: fakeHost,
    });
    const attached = await visitor.start();
    assert.deepEqual(attached, { url: running.url, owned: false, ui: true });
    assert.equal(visitor.isOwned(), false);
    await visitor.stop();
    assert.equal(await probeServer(running.url), true);
  } finally {
    await owner.stop();
  }
});

test("probeUi accepts only an HTML page that is not an error", async () => {
  const page = (status, contentType) => async (url) => {
    assert.equal(url, "http://x/");
    return { ok: status < 400, status, headers: new Headers({ "content-type": contentType }) };
  };
  assert.equal(await probeUi("http://x", { fetchImpl: page(200, "text/html; charset=utf-8") }), true);
  assert.equal(await probeUi("http://x", { fetchImpl: page(404, "text/html; charset=utf-8") }), false);
  assert.equal(await probeUi("http://x", { fetchImpl: page(200, "application/json") }), false);
  const unreachable = async () => {
    throw new Error("ECONNREFUSED");
  };
  assert.equal(await probeUi("http://x", { fetchImpl: unreachable }), false);
});

test("reports no UI when it attaches to a server whose root is 404", async () => {
  const owner = createServerSupervisor({ config: configFor("api-only"), hostScript: fakeHost });
  const running = await owner.start();
  try {
    const visitor = createServerSupervisor({
      config: configFor("ready", { expectedUrl: running.url }),
      hostScript: fakeHost,
      forkImpl: () => assert.fail("must not spawn"),
    });
    const attached = await visitor.start();
    assert.deepEqual(attached, { url: running.url, owned: false, ui: false });
    assert.equal(visitor.isOwned(), false);
  } finally {
    await owner.stop();
  }
});

test("surfaces the startup error reported by the host", async () => {
  const supervisor = createServerSupervisor({ config: configFor("error"), hostScript: fakeHost });
  await assert.rejects(supervisor.start(), /boom/);
  assert.equal(supervisor.isOwned(), false);
});

test("fails when the host exits before it is ready", async () => {
  const supervisor = createServerSupervisor({ config: configFor("crash"), hostScript: fakeHost });
  await assert.rejects(supervisor.start(), /exited during startup \(code 7/);
});

test("fails without spawning when no server is installed", async () => {
  const supervisor = createServerSupervisor({
    config: configFor("ready", { serverMode: null }),
    hostScript: fakeHost,
    forkImpl: () => assert.fail("must not spawn"),
  });
  await assert.rejects(supervisor.start(), /No CorpForge server found/);
});

test("kills a host that ignores the shutdown request", async () => {
  const supervisor = createServerSupervisor({
    config: configFor("ignore-shutdown"),
    hostScript: fakeHost,
    stopTimeoutMs: 300,
  });
  const result = await supervisor.start();
  await supervisor.stop();
  assert.equal(await probeServer(result.url), false);
});

test("reports an exit that happens after startup, but not a requested stop", async () => {
  const exits = [];
  const crashing = createServerSupervisor({
    config: configFor("crash-after-ready"),
    hostScript: fakeHost,
    onUnexpectedExit: (status) => exits.push(status),
  });
  await crashing.start();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.deepEqual(exits, [{ code: 3, signal: null, cause: "unclear", databaseError: null }]);

  const stopped = createServerSupervisor({
    config: configFor("ready"),
    hostScript: fakeHost,
    onUnexpectedExit: (status) => exits.push(status),
  });
  await stopped.start();
  await stopped.stop();
  assert.equal(exits.length, 1);
});

test("fails as stalled when the host shows no sign of progress", async () => {
  const started = Date.now();
  const supervisor = createServerSupervisor({
    config: configFor("stuck"),
    hostScript: fakeHost,
    stallTimeoutMs: 400,
    // A host stuck while loading cannot answer a shutdown request: the
    // supervisor must kill it rather than wait for this.
    stopTimeoutMs: 60_000,
  });
  await assert.rejects(supervisor.start(), (error) => {
    assert.equal(error.code, "STARTUP_STALLED");
    assert.match(error.message, /no progress for 0s/);
    return true;
  });
  assert.ok(Date.now() - started < 10_000);
  assert.equal(supervisor.isOwned(), false);
});

test("heartbeats that spend no CPU do not count as progress", async () => {
  const supervisor = createServerSupervisor({
    config: configFor("idle-beats"),
    hostScript: fakeHost,
    stallTimeoutMs: 400,
  });
  await assert.rejects(supervisor.start(), (error) => error.code === "STARTUP_STALLED");
});

test("keeps waiting past the stall timeout while the host spends CPU", async () => {
  const phases = [];
  const supervisor = createServerSupervisor({
    config: configFor("slow-busy"),
    hostScript: fakeHost,
    stallTimeoutMs: 400,
    onProgress: ({ phase }) => phases.push(phase),
  });
  const result = await supervisor.start();
  assert.equal(result.owned, true);
  assert.deepEqual(phases, ["loading", "starting"]);
  await supervisor.stop();
});

test("keeps waiting past the stall timeout while the host writes its log", async () => {
  const supervisor = createServerSupervisor({
    config: configFor("slow-chatty"),
    hostScript: fakeHost,
    stallTimeoutMs: 400,
  });
  const result = await supervisor.start();
  assert.equal(result.owned, true);
  await supervisor.stop();
});

test("gives up at the overall limit even while the host keeps logging", async () => {
  const supervisor = createServerSupervisor({
    config: configFor("chatty-forever"),
    hostScript: fakeHost,
    stallTimeoutMs: 400,
    startTimeoutMs: 1200,
  });
  await assert.rejects(supervisor.start(), (error) => {
    assert.notEqual(error.code, "STARTUP_STALLED");
    assert.match(error.message, /did not become ready within 1s/);
    return true;
  });
});

function recordingFork(sent) {
  return (...args) => {
    const child = fork(...args);
    const send = child.send.bind(child);
    child.send = (message) => {
      sent.push(message);
      return send(message);
    };
    return child;
  };
}

test("tells the host why it must stop", async () => {
  const sent = [];
  const supervisor = createServerSupervisor({
    config: configFor("ready"),
    hostScript: fakeHost,
    forkImpl: recordingFork(sent),
  });
  await supervisor.start();
  await supervisor.stop({ cause: "requested" });
  assert.deepEqual(sent, [{ type: "shutdown", cause: "requested" }]);
});

test("a failed start stops the host as a server error", async () => {
  const sent = [];
  const supervisor = createServerSupervisor({
    config: configFor("chatty-forever"),
    hostScript: fakeHost,
    startTimeoutMs: 1200,
    forkImpl: recordingFork(sent),
  });
  await assert.rejects(supervisor.start(), /did not become ready/);
  assert.deepEqual(sent, [{ type: "shutdown", cause: "server_error" }]);
});

test("reports the cause of an exit from the last database status", async () => {
  const exitOf = async (mode) => {
    const statuses = [];
    const exit = await new Promise((resolve, reject) => {
      createServerSupervisor({
        config: configFor(mode),
        hostScript: fakeHost,
        onDatabaseStatus: (status) => statuses.push(status.state),
        onUnexpectedExit: resolve,
      }).start().catch(reject);
    });
    return { ...exit, statuses };
  };
  assert.deepEqual(await exitOf("exit-zero-after-ready"), {
    code: 0, signal: null, cause: "unclear", databaseError: null, statuses: [],
  });
  assert.deepEqual(await exitOf("database-waiting"), {
    code: 1, signal: null, cause: "memory", databaseError: null, statuses: ["waiting_for_memory"],
  });
  assert.deepEqual(await exitOf("database-recovered"), {
    code: 1, signal: null, cause: "unclear", databaseError: null, statuses: ["waiting_for_memory", "recovered"],
  });
  assert.deepEqual(await exitOf("database-failed"), {
    code: 1, signal: null, cause: "other", databaseError: "damaged data", statuses: ["waiting_for_memory", "failed"],
  });
});

test("reports the cause of a failed start", async () => {
  const causeOf = async (mode, overrides = {}) => {
    const supervisor = createServerSupervisor({ config: configFor(mode), hostScript: fakeHost, ...overrides });
    return supervisor.start().then(() => assert.fail("must not start"), (error) => error.failureCause);
  };
  assert.equal(await causeOf("error"), "other");
  assert.equal(await causeOf("error-memory"), "memory");
  assert.equal(await causeOf("crash"), "unclear");
  const failingFork = (code) => () => {
    throw Object.assign(new Error(`spawn ${code}`), { code });
  };
  assert.equal(await causeOf("ready", { forkImpl: failingFork("ENOMEM") }), "memory");
  assert.equal(await causeOf("ready", { forkImpl: failingFork("UNKNOWN") }), "unclear");
});

test("does not launch a server when it is stopped while it looks for a running one", async () => {
  let answer;
  const supervisor = createServerSupervisor({
    config: configFor("ready"),
    hostScript: fakeHost,
    fetchImpl: () => new Promise((_, reject) => {
      answer = () => reject(new Error("ECONNREFUSED"));
    }),
    forkImpl: () => assert.fail("must not spawn"),
  });
  const starting = supervisor.start();
  await supervisor.stop();
  answer();
  await assert.rejects(starting, /stopped before it was launched/);
});

test("does not own a server that has already exited", async () => {
  let supervisor;
  const ownedAtExit = await new Promise((resolve, reject) => {
    supervisor = createServerSupervisor({
      config: configFor("crash-after-ready"),
      hostScript: fakeHost,
      onUnexpectedExit: () => resolve(supervisor.isOwned()),
    });
    supervisor.start().catch(reject);
  });
  assert.equal(ownedAtExit, false);
  await supervisor.stop();
});
