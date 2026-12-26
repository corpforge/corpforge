import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeLocalBrowserTool } from "../services/connectors/local-browser/client.js";
import { LocalBrowserLaunchError, chromeEnvironment, playwrightChromeLauncher } from "../services/connectors/local-browser/launcher.js";
import { localBrowserProfileFor } from "../services/connectors/local-browser/profiles.js";
import { createSavedSessionStore } from "../services/connectors/local-browser/saved-session.js";
import { createLocalBrowserSessions } from "../services/connectors/local-browser/sessions.js";
import { isPidAlive } from "../services/local-service-supervisor.js";
import { fakeProcessRecord } from "./helpers/local-browser.js";

/**
 * Drives the Google Chrome installed on this machine (headless) against a
 * local page. It proves the real Playwright path, not a fixture. Machines
 * without Chrome report this suite as skipped with the reason.
 */
const PAGE = `<!doctype html><html><head><title>Fixture login</title></head><body>
<h1>Sign in</h1>
<label>Email <input name="email"></label>
<button onclick="document.querySelector('h1').textContent='Welcome ' + document.querySelector('input').value; console.error('fixture console error')">Continue</button>
</body></html>`;

// Renders its content only after a fetch completes, like a single-page app.
const SPA_PAGE = `<!doctype html><html><head><title>Fixture app</title></head><body><div id="root"></div>
<script>fetch('/data').then(r => r.json()).then(d => { document.getElementById('root').innerHTML = '<h1>' + d.heading + '</h1>'; });</script>
</body></html>`;

let server: http.Server;
let baseUrl = "";
let chromeMissing: string | null = null;
let screenshotRoot = "";
let rotations = 0;
let whoamiVisits = 0;
let lastWhoami = "";

beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.url === "/sign-in") {
      response.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "fixture_session=signed-in; Max-Age=3600; Path=/" });
      response.end("<!doctype html><title>Signed in</title>");
      return;
    }
    if (request.url === "/rotate") {
      // Replaces its sign-in cookie on each use, like a site that rotates session tokens.
      rotations += 1;
      response.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": `fixture_token=t${rotations}; Max-Age=3600; Path=/; HttpOnly` });
      response.end("<!doctype html><title>Rotated</title>");
      return;
    }
    if (request.url === "/whoami") {
      const signedIn = (request.headers.cookie ?? "").includes("fixture_session=signed-in");
      whoamiVisits += 1;
      lastWhoami = signedIn ? "Signed in" : "Signed out";
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<!doctype html><title>${signedIn ? "Signed in" : "Signed out"}</title>`);
      return;
    }
    if (request.url === "/data") {
      setTimeout(() => { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify({ heading: "Rendered dashboard" })); }, 400);
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(request.url === "/app" ? SPA_PAGE : PAGE);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  screenshotRoot = await fs.mkdtemp(path.join(os.tmpdir(), "local-browser-shots-"));
  try {
    const probe = await playwrightChromeLauncher().launch({ headless: true, timeoutMs: 30_000 });
    await probe.close();
  } catch (error) {
    if (error instanceof LocalBrowserLaunchError && error.code === "local_browser_chrome_missing") chromeMissing = error.message;
    else throw error;
  }
}, 60_000);

afterAll(async () => {
  await new Promise(resolve => server?.close(resolve));
  if (screenshotRoot) await fs.rm(screenshotRoot, { recursive: true, force: true });
});

describe("Local Browser with real Chrome", () => {
  it("navigates, reads, types, clicks, captures and closes the real browser process", async (context) => {
    if (chromeMissing) context.skip(chromeMissing);
    const processRecord = fakeProcessRecord();
    const sessions = createLocalBrowserSessions({
      launcher: playwrightChromeLauncher(), headless: () => true, processRecord, screenshotRoot: () => screenshotRoot,
      subscribe: () => () => undefined, store: createSavedSessionStore({ key: () => Buffer.alloc(32, 7) }),
    });
    const call = (toolName: string, parameters: unknown = {}) => executeLocalBrowserTool({
      binding: { companyId: "company-a", agentId: "agent-a", runId: "run-real", issueId: null },
      connection: { companyId: "company-a" }, toolName, parameters, deploymentExposure: "private",
      deadlineAt: Date.now() + 30_000,
    }, sessions);

    expect(await call("browser_navigate", { url: baseUrl })).toMatchObject({ url: baseUrl, title: "Fixture login", profile: "fresh" });
    const snapshot = await call("browser_snapshot") as { snapshot: string };
    expect(snapshot.snapshot).toContain('heading "Sign in"');
    expect(snapshot.snapshot).toContain('button "Continue"');

    await call("browser_type", { selector: "role=textbox[name=\"Email\"]", text: "qa@example.com" });
    await call("browser_click", { selector: "role=button[name=\"Continue\"]" });
    expect((await call("browser_snapshot") as { snapshot: string }).snapshot).toContain('heading "Welcome qa@example.com"');

    const shot = await call("browser_screenshot") as { path: string };
    expect((await fs.readFile(shot.path)).subarray(1, 4).toString()).toBe("PNG");
    expect(await call("browser_console")).toMatchObject({ entries: [expect.objectContaining({ level: "error", text: "fixture console error" })] });

    const [{ pid }] = [...processRecord.records.values()];
    expect(isPidAlive(pid)).toBe(true);
    expect(await call("browser_close")).toEqual({ closed: true });
    expect(processRecord.records.size).toBe(0);
    await expect.poll(() => isPidAlive(pid), { timeout: 10_000 }).toBe(false);
  }, 90_000);

  it("lets a single-page app finish rendering before the first snapshot", async (context) => {
    if (chromeMissing) context.skip(chromeMissing);
    const sessions = createLocalBrowserSessions({
      launcher: playwrightChromeLauncher(), headless: () => true, processRecord: fakeProcessRecord(), screenshotRoot: () => screenshotRoot,
      subscribe: () => () => undefined,
    });
    const call = (toolName: string, parameters: unknown = {}) => executeLocalBrowserTool({
      binding: { companyId: "company-a", agentId: "agent-a", runId: "run-spa", issueId: null },
      connection: { companyId: "company-a" }, toolName, parameters, deploymentExposure: "private",
      deadlineAt: Date.now() + 30_000,
    }, sessions);
    try {
      await call("browser_navigate", { url: `${baseUrl}app` });
      expect((await call("browser_snapshot") as { snapshot: string }).snapshot).toContain('heading "Rendered dashboard"');
    } finally {
      await sessions.closeAll();
    }
  }, 90_000);

  it("keeps sign-ins in a saved profile between runs and forgets them in a fresh one", async (context) => {
    if (chromeMissing) context.skip(chromeMissing);
    const processRecord = fakeProcessRecord();
    const sessions = createLocalBrowserSessions({
      launcher: playwrightChromeLauncher(), headless: () => true, processRecord, screenshotRoot: () => screenshotRoot,
      subscribe: () => () => undefined,
    });
    const profile = localBrowserProfileFor({
      id: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId: "company-a", config: { methodConfig: { profile: "saved" } },
    }, () => screenshotRoot)!;
    const owner = (runId: string) => ({ companyId: "company-a", agentId: "agent-a", runId, issueId: null });
    const titleAfter = async (runId: string, url: string, useProfile: boolean) => {
      const session = await sessions.acquire(owner(runId), 30_000, { profile: useProfile ? profile : null });
      await session.browser.page.navigate(url, 30_000);
      return session.browser.page.title(5_000);
    };
    try {
      expect(await titleAfter("run-sign-in", `${baseUrl}sign-in`, true)).toBe("Signed in");
      expect(processRecord.records.size).toBe(1);
      await sessions.release("run-sign-in");

      expect(await titleAfter("run-later", `${baseUrl}whoami`, true)).toBe("Signed in");
      await sessions.release("run-later");
      expect(await titleAfter("run-fresh", `${baseUrl}whoami`, false)).toBe("Signed out");
    } finally {
      await sessions.closeAll();
    }
    expect(processRecord.records.size).toBe(0);
  }, 120_000);

  it("runs two signed-in browsers from one saved profile at once and makes a rotating site exclusive", async (context) => {
    if (chromeMissing) context.skip(chromeMissing);
    const store = createSavedSessionStore({ key: () => Buffer.alloc(32, 7) });
    const sessions = createLocalBrowserSessions({
      launcher: playwrightChromeLauncher(), headless: () => true, processRecord: fakeProcessRecord(), screenshotRoot: () => screenshotRoot,
      subscribe: () => () => undefined, store,
    });
    const profile = localBrowserProfileFor({
      id: "1b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId: "company-a", config: { methodConfig: { profile: "saved" } },
    }, () => screenshotRoot)!;
    const owner = (runId: string) => ({ companyId: "company-a", agentId: "agent-a", runId, issueId: null });
    try {
      const signIn = await sessions.acquire(owner("run-sign-in"), 30_000, { profile });
      await signIn.browser.page.navigate(`${baseUrl}sign-in`, 30_000);
      await sessions.release("run-sign-in");

      const [first, second] = await Promise.all([
        sessions.acquire(owner("run-a"), 30_000, { profile }), sessions.acquire(owner("run-b"), 30_000, { profile }),
      ]);
      expect(first.browser.pid).not.toBe(second.browser.pid);
      for (const session of [first, second]) {
        await session.browser.page.navigate(`${baseUrl}whoami`, 30_000);
        expect(await session.browser.page.title(5_000)).toBe("Signed in");
      }
      await first.browser.page.navigate(`${baseUrl}rotate`, 30_000);
      await sessions.release("run-a");
      await sessions.release("run-b");
      expect(await sessions.exclusiveSites(profile)).toEqual({ listed: [], detected: [] });

      // The first visit set the token; using it again replaces it, which is a rotation.
      const again = await sessions.acquire(owner("run-c"), 30_000, { profile });
      await again.browser.page.navigate(`${baseUrl}rotate`, 30_000);
      await sessions.release("run-c");
      expect(await sessions.exclusiveSites(profile)).toEqual({ listed: [], detected: ["127.0.0.1"] });
    } finally {
      await sessions.closeAll();
    }
  }, 120_000);

  it("carries a fresh profile's page and session to the browser that replaces the hidden one at hand-over", async (context) => {
    if (chromeMissing) context.skip(chromeMissing);
    const chrome = playwrightChromeLauncher();
    const requested: boolean[] = [];
    const visitsBefore = whoamiVisits;
    const processRecord = fakeProcessRecord();
    const sessions = createLocalBrowserSessions({
      launcher: { launch: (input) => { requested.push(input.headless); return chrome.launch({ ...input, headless: true }); } },
      headless: () => undefined, processRecord, screenshotRoot: () => screenshotRoot, subscribe: () => () => undefined,
    });
    const owner = { companyId: "company-a", agentId: "agent-a", runId: "run-hand-over", issueId: "issue-a" };
    try {
      const hidden = await sessions.acquire(owner, 30_000);
      await hidden.browser.page.navigate(`${baseUrl}sign-in`, 30_000);
      await hidden.browser.page.navigate(`${baseUrl}whoami`, 30_000);
      const hiddenPid = hidden.browser.pid!;
      expect(await sessions.handOver(owner, "Check the page.")).toMatchObject({ reopened: true, pageLoaded: true });
      expect(requested).toEqual([true, false]);
      expect(lastWhoami).toBe("Signed in");
      expect(whoamiVisits).toBe(visitsBefore + 2);
      const pids = [...processRecord.records.values()].map(record => record.pid);
      expect(pids).toHaveLength(1);
      expect(pids[0]).not.toBe(hiddenPid);
      expect(isPidAlive(pids[0])).toBe(true);
      await expect.poll(() => isPidAlive(hiddenPid), { timeout: 10_000 }).toBe(false);
      await sessions.closeAll();
      await expect.poll(() => isPidAlive(pids[0]), { timeout: 10_000 }).toBe(false);
      expect(processRecord.records.size).toBe(0);
    } finally {
      await sessions.closeAll();
    }
  }, 120_000);

  it("moves the sign-ins of a Chrome profile folder from an earlier release into the saved session", async (context) => {
    if (chromeMissing) context.skip(chromeMissing);
    const profile = localBrowserProfileFor({
      id: "2b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId: "company-a", config: { methodConfig: { profile: "saved" } },
    }, () => screenshotRoot)!;
    const { chromium } = await import("playwright-core");
    const old = await chromium.launchPersistentContext(profile.userDataDir, { channel: "chrome", headless: true, env: chromeEnvironment() });
    const page = old.pages()[0] ?? await old.newPage();
    await page.goto(`${baseUrl}sign-in`);
    await old.close();

    const sessions = createLocalBrowserSessions({
      launcher: playwrightChromeLauncher(), headless: () => true, processRecord: fakeProcessRecord(), screenshotRoot: () => screenshotRoot,
      subscribe: () => () => undefined, store: createSavedSessionStore({ key: () => Buffer.alloc(32, 7) }),
    });
    try {
      const session = await sessions.acquire({ companyId: "company-a", agentId: "agent-a", runId: "run-import", issueId: null }, 30_000, { profile });
      await session.browser.page.navigate(`${baseUrl}whoami`, 30_000);
      expect(await session.browser.page.title(5_000)).toBe("Signed in");
    } finally {
      await sessions.closeAll();
    }
  }, 120_000);
});
