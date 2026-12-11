import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@corpforge/shared";
import { nativeProviderCatalogFor } from "../services/native-provider-catalogs.js";
import {
  LOCAL_BROWSER_CONNECTION_URL, LOCAL_BROWSER_METHOD, LOCAL_BROWSER_SLUG, LOCAL_BROWSER_TOOLS, isLocalBrowserConnection, localBrowserRisk,
} from "../services/connectors/local-browser/catalog.js";
import { executeLocalBrowserTool, removeLocalBrowserProfile } from "../services/connectors/local-browser/client.js";
import { LocalBrowserLaunchError, chromeEnvironment } from "../services/connectors/local-browser/launcher.js";
import { isPlaywrightChromeCommandLine, reapOrphanedLocalBrowsers } from "../services/connectors/local-browser/orphans.js";
import { localBrowserProfileFor, localBrowserProfileMode } from "../services/connectors/local-browser/profiles.js";
import { PERSON_WINDOW_LIFETIME_MS, createLocalBrowserSessions, type LocalBrowserSessionsDeps } from "../services/connectors/local-browser/sessions.js";
import type { LocalServiceRegistryRecord } from "../services/local-service-supervisor.js";
import { fakeLauncher, fakeProcessRecord } from "./helpers/local-browser.js";

const companyId = "company-a";
const agentId = "agent-a";

function harness(options: Parameters<typeof fakeLauncher>[0] = {}, deps: Partial<LocalBrowserSessionsDeps> = {}) {
  const { launcher, launched } = fakeLauncher(options);
  const processRecord = fakeProcessRecord();
  let listener: ((event: LiveEvent) => void) | null = null;
  const subscribe = vi.fn((next: (event: LiveEvent) => void) => {
    listener = next;
    return () => { listener = null; };
  });
  const scheduled = new Map<string, { at: number; run: () => void }>();
  const scheduler = {
    schedule: (key: string, at: number, run: () => void) => { scheduled.set(key, { at, run }); },
    cancel: (key: string) => { scheduled.delete(key); },
  };
  const sessions = createLocalBrowserSessions({
    launcher, processRecord, subscribe, headless: () => true, screenshotRoot: () => "/tmp/local-browser-test",
    scheduler, now: () => 1_000_000, ...deps,
  });
  const runStatus = (runId: string, status: string) => listener?.({
    id: 1, companyId, type: "heartbeat.run.status", createdAt: new Date().toISOString(), payload: { runId, status },
  } as LiveEvent);
  const call = (toolName: string, parameters: unknown = {}, binding: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    executeLocalBrowserTool({
      binding: { companyId, agentId, runId: "run-1", issueId: "issue-1", ...binding },
      connection: { companyId }, toolName, parameters, deploymentExposure: "private", ...extra,
    } as Parameters<typeof executeLocalBrowserTool>[0], sessions);
  return { sessions, launched, processRecord, subscribe, runStatus, call, scheduled, hasListener: () => listener !== null };
}

describe("Local Browser catalog", () => {
  it("registers as a native provider recognised only by its exact identity", () => {
    const connection = { transport: "rest_api", config: { sourceTemplateKey: LOCAL_BROWSER_SLUG, connectionMethodKey: LOCAL_BROWSER_METHOD, url: LOCAL_BROWSER_CONNECTION_URL } };
    expect(nativeProviderCatalogFor(connection)?.slug).toBe(LOCAL_BROWSER_SLUG);
    expect(isLocalBrowserConnection({ ...connection, transport: "mcp_remote" })).toBe(false);
    expect(isLocalBrowserConnection({ ...connection, config: { ...connection.config, url: "https://example.com" } })).toBe(false);
  });

  it("offers reviewed tools without script evaluation and classifies their risk", () => {
    expect(LOCAL_BROWSER_TOOLS.map(tool => tool.name).sort()).toEqual([
      "browser_click", "browser_close", "browser_console", "browser_hand_over", "browser_navigate", "browser_screenshot", "browser_snapshot", "browser_type",
    ]);
    expect(localBrowserRisk("browser_snapshot")).toBe("read");
    expect(localBrowserRisk("browser_click")).toBe("write");
    expect(localBrowserRisk("browser_evaluate")).toBe("destructive");
  });

  it("tells agents when the browser is the right tool and that it is not the person's browser", () => {
    const navigate = LOCAL_BROWSER_TOOLS.find(tool => tool.name === "browser_navigate")!.description;
    expect(navigate).toContain("To read or search public web pages, use your web fetch or search tools instead");
    expect(navigate).toContain("not the person's browser");
    expect(navigate).toContain("cannot leave a page open for them");
  });
});

describe("Local Browser sessions", () => {
  it("starts one browser per run even when calls arrive together, and records its process", async () => {
    const h = harness();
    const owner = { companyId, agentId, runId: "run-1", issueId: null };
    const [first, second] = await Promise.all([h.sessions.acquire(owner, 5_000), h.sessions.acquire(owner, 5_000)]);
    expect(first).toBe(second);
    expect(h.launched).toHaveLength(1);
    expect([...h.processRecord.records.values()]).toEqual([{ runId: "run-1", companyId, pid: 4242 }]);
    await h.sessions.acquire({ ...owner, runId: "run-2" }, 5_000);
    expect(h.launched).toHaveLength(2);
  });

  it("refuses another agent or company the run's browser", async () => {
    const h = harness();
    await h.sessions.acquire({ companyId, agentId, runId: "run-1", issueId: null }, 5_000);
    await expect(h.sessions.acquire({ companyId, agentId: "agent-b", runId: "run-1", issueId: null }, 5_000)).rejects.toThrow("another run");
    expect(() => h.sessions.current({ companyId: "company-b", agentId, runId: "run-1", issueId: null })).toThrow("another run");
  });

  it("listens for run events only while a browser is open and closes it when the run ends", async () => {
    const h = harness();
    expect(h.subscribe).not.toHaveBeenCalled();
    await h.sessions.acquire({ companyId, agentId, runId: "run-1", issueId: null }, 5_000);
    expect(h.hasListener()).toBe(true);
    h.runStatus("run-1", "running");
    h.runStatus("other-run", "succeeded");
    expect(h.launched[0].closed).toBe(false);
    h.runStatus("run-1", "succeeded");
    await vi.waitFor(() => expect(h.launched[0].closed).toBe(true));
    expect(h.sessions.size()).toBe(0);
    expect(h.hasListener()).toBe(false);
    expect(h.processRecord.records.size).toBe(0);
  });

  it.each(["failed", "cancelled", "timed_out", "interrupted"])("closes the browser when the run is %s", async status => {
    const h = harness();
    await h.sessions.acquire({ companyId, agentId, runId: "run-1", issueId: null }, 5_000);
    h.runStatus("run-1", status);
    await vi.waitFor(() => expect(h.launched[0].closed).toBe(true));
  });

  it("closes a browser that finishes starting after its run ended", async () => {
    const h = harness({ delayMs: 20 });
    const pending = h.sessions.acquire({ companyId, agentId, runId: "run-1", issueId: null }, 5_000);
    h.runStatus("run-1", "cancelled");
    await expect(pending).rejects.toThrow("ended before");
    expect(h.launched[0].closed).toBe(true);
    expect(h.sessions.size()).toBe(0);
    expect(h.processRecord.records.size).toBe(0);
    expect(h.hasListener()).toBe(false);
  });

  it("forgets a browser that exits on its own", async () => {
    const h = harness();
    await h.sessions.acquire({ companyId, agentId, runId: "run-1", issueId: null }, 5_000);
    h.launched[0].exitUnexpectedly();
    expect(h.sessions.size()).toBe(0);
    expect(h.hasListener()).toBe(false);
    await vi.waitFor(() => expect(h.processRecord.records.size).toBe(0));
  });

  it("keeps only the most recent console entries", async () => {
    const h = harness();
    const session = await h.sessions.acquire({ companyId, agentId, runId: "run-1", issueId: null }, 5_000);
    for (let index = 0; index < 250; index += 1) h.launched[0].emitConsole({ kind: "console", level: "log", text: `line ${index}` });
    expect(session.console).toHaveLength(200);
    expect(session.console[0].text).toBe("line 50");
  });
});

describe("Local Browser hand-over to a person", () => {
  const owner = { companyId, agentId, runId: "run-1", issueId: "issue-1" };
  const visible = (onHandoverClosed = vi.fn()) => ({ h: harness({}, { headless: () => false, onHandoverClosed }), onHandoverClosed });

  it("hands the page over through the tool and tells the agent to end its turn", async () => {
    const { h, onHandoverClosed } = visible();
    await h.call("browser_navigate", { url: "https://www.example.com/news/1" });
    const result = await h.call("browser_hand_over", { message: "Te dejo la noticia abierta." }) as Record<string, unknown>;
    expect(result).toMatchObject({
      url: "https://www.example.com/news/1", handedOver: true, closesAt: new Date(1_000_000 + PERSON_WINDOW_LIFETIME_MS).toISOString(),
    });
    expect(result.next).toContain("in_review");
    await expect(h.call("browser_snapshot")).rejects.toMatchObject({ details: { code: "local_browser_not_open" } });
    h.launched[0].exitUnexpectedly();
    expect(onHandoverClosed).toHaveBeenCalledWith(expect.objectContaining({
      owner: { companyId, agentId, runId: "run-1", issueId: "issue-1" }, message: "Te dejo la noticia abierta.", reason: "closed",
    }));
  });

  it("needs a task to wake the agent on", async () => {
    const { h } = visible();
    await h.call("browser_navigate", { url: "https://www.example.com/" }, { issueId: null });
    await expect(h.call("browser_hand_over", { message: "Sign in." }, { issueId: null }))
      .rejects.toMatchObject({ status: 409, details: { code: "local_browser_task_required" } });
    await expect(h.call("browser_hand_over", { message: "" })).rejects.toMatchObject({ details: { code: "local_browser_arguments_invalid" } });
  });

  it("keeps the window open after the run ends and reports when the person closes it", async () => {
    const { h, onHandoverClosed } = visible();
    const session = await h.sessions.acquire(owner, 5_000);
    await session.browser.page.navigate("http://127.0.0.1:3998/login", 5_000);
    const handed = await h.sessions.handOver(owner, "Sign in, then close the window.");
    expect(handed).toEqual({ closesAt: 1_000_000 + PERSON_WINDOW_LIFETIME_MS });
    expect(h.sessions.current(owner)).toBeNull();

    h.runStatus("run-1", "succeeded");
    await Promise.resolve();
    expect(h.launched[0].closed).toBe(false);
    expect(h.scheduled.get("handover:run-1")?.at).toBe(1_000_000 + PERSON_WINDOW_LIFETIME_MS);
    expect(h.hasListener()).toBe(false);

    h.launched[0].exitUnexpectedly();
    expect(onHandoverClosed).toHaveBeenCalledWith({
      owner, message: "Sign in, then close the window.", url: "http://127.0.0.1:3998/login", reason: "closed",
    });
    expect(h.scheduled.size).toBe(0);
    expect(h.sessions.size()).toBe(0);
    expect(h.processRecord.records.size).toBe(0);
  });

  it("closes a forgotten window at its deadline and says so", async () => {
    const { h, onHandoverClosed } = visible();
    await h.sessions.acquire(owner, 5_000);
    await h.sessions.handOver(owner, "Read the article.");
    h.scheduled.get("handover:run-1")!.run();
    await vi.waitFor(() => expect(onHandoverClosed).toHaveBeenCalledTimes(1));
    expect(h.launched[0].closed).toBe(true);
    expect(onHandoverClosed).toHaveBeenCalledWith(expect.objectContaining({ reason: "timed_out" }));
  });

  it("refuses to hand over a hidden browser or one that is not open", async () => {
    const h = harness();
    await expect(h.sessions.handOver(owner, "Sign in.")).rejects.toMatchObject({ code: "local_browser_not_open", status: 409 });
    await h.sessions.acquire(owner, 5_000);
    await expect(h.sessions.handOver(owner, "Sign in.")).rejects.toMatchObject({ code: "local_browser_handover_hidden", status: 409 });
    expect(h.sessions.current(owner)).not.toBeNull();
  });

  it("holds a saved profile for the person until the window closes, and a shutdown wakes no one", async () => {
    const { h, onHandoverClosed } = visible();
    const profile = { key: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId, userDataDir: path.join(os.tmpdir(), "local-browser-handover-tests") };
    await h.sessions.acquire(owner, 5_000, { profile });
    await h.sessions.handOver(owner, "Sign in.");
    expect(h.sessions.profileState(profile.key)).toEqual({ state: "person", closesAt: new Date(1_000_000 + PERSON_WINDOW_LIFETIME_MS).toISOString() });
    await expect(h.sessions.acquire({ ...owner, runId: "run-2" }, 5_000, { profile }))
      .rejects.toThrow("A person has the saved browser profile open");

    await h.sessions.closeAll();
    expect(h.launched[0].closed).toBe(true);
    expect(onHandoverClosed).not.toHaveBeenCalled();
    expect(h.sessions.profileState(profile.key)).toEqual({ state: "closed" });
  });

  it("lets the Apps panel close a handed-over saved profile like the person would", async () => {
    const { h, onHandoverClosed } = visible();
    const profile = { key: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId, userDataDir: path.join(os.tmpdir(), "local-browser-handover-tests") };
    await h.sessions.acquire(owner, 5_000, { profile });
    await h.sessions.handOver(owner, "Sign in.");
    expect(await h.sessions.closeForPerson(profile.key)).toBe(true);
    expect(onHandoverClosed).toHaveBeenCalledWith(expect.objectContaining({ reason: "closed" }));
    expect(h.sessions.profileState(profile.key)).toEqual({ state: "closed" });
  });

  it("closes a handed-over window without waking the agent when the connection is removed", async () => {
    const { h, onHandoverClosed } = visible();
    const profile = { key: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId, userDataDir: path.join(os.tmpdir(), "local-browser-handover-tests") };
    await h.sessions.acquire(owner, 5_000, { profile });
    await h.sessions.handOver(owner, "Sign in.");
    expect(await h.sessions.closeProfile(profile.key)).toBe(true);
    expect(h.launched[0].closed).toBe(true);
    expect(onHandoverClosed).not.toHaveBeenCalled();
    expect(h.scheduled.size).toBe(0);
    expect(await h.sessions.closeProfile(profile.key)).toBe(false);
  });
});

describe("Local Browser saved profiles", () => {
  const profileRoot = path.join(os.tmpdir(), "local-browser-profile-tests");
  const connectionId = "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10";
  const savedConnection = { id: connectionId, companyId, config: { methodConfig: { profile: "saved" } } };
  const profile = localBrowserProfileFor(savedConnection, () => profileRoot)!;
  const run = (runId: string) => ({ companyId, agentId, runId, issueId: null });

  it("reads the profile choice from the connection and keeps fresh profiles by default", () => {
    expect(localBrowserProfileMode(undefined)).toBe("fresh");
    expect(localBrowserProfileMode({ methodConfig: { profile: "fresh" } })).toBe("fresh");
    expect(localBrowserProfileMode({ methodConfig: { profile: "saved" } })).toBe("saved");
    expect(localBrowserProfileFor({ ...savedConnection, config: {} }, () => profileRoot)).toBeNull();
    expect(profile).toEqual({ key: connectionId, companyId, userDataDir: path.join(profileRoot, "local-browser", "profiles", connectionId) });
    expect(() => localBrowserProfileFor({ ...savedConnection, id: "../escape" }, () => profileRoot)).toThrow("Invalid");
  });

  it("starts a run's browser on the saved profile and lets one run hold it at a time", async () => {
    const h = harness();
    await h.sessions.acquire(run("run-1"), 5_000, { profile });
    expect(h.launched[0].input).toMatchObject({ userDataDir: profile.userDataDir, headless: true });
    await expect(h.sessions.acquire(run("run-2"), 5_000, { profile })).rejects.toMatchObject({ code: "local_browser_profile_busy", status: 409 });
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "run" });
    const personRefused = h.sessions.openForPerson(profile, "user-1", 5_000);
    await expect(personRefused).rejects.toMatchObject({ code: "local_browser_profile_busy", status: 409 });
    await expect(personRefused).rejects.toThrow("An agent run is using the saved browser profile. Open the sign-in window after the run finishes.");

    h.runStatus("run-1", "succeeded");
    await vi.waitFor(() => expect(h.launched[0].closed).toBe(true));
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });
    await h.sessions.acquire(run("run-2"), 5_000, { profile });
    expect(h.launched).toHaveLength(2);
  });

  it("tells the agent that sign-ins persist and how a person signs in", async () => {
    const h = harness();
    const result = await h.call("browser_navigate", { url: "http://localhost:3000/" }, {}, { connection: savedConnection }) as Record<string, unknown>;
    expect(result).toMatchObject({ profile: "saved" });
    expect(result.signIn).toContain("browser_hand_over");
    expect(result.signIn).toContain("never ask for the password");
    expect(h.launched[0].input.userDataDir).toMatch(/0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10$/);
  });

  it("releases the profile when a saved-profile launch fails", async () => {
    const h = harness({ failWith: new LocalBrowserLaunchError("busy", "local_browser_profile_in_use") });
    await expect(h.sessions.acquire(run("run-1"), 5_000, { profile })).rejects.toMatchObject({ code: "local_browser_profile_in_use" });
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });
  });

  it("opens one visible window for a person, keeps agents out and closes it at its deadline", async () => {
    const h = harness();
    const window = await h.sessions.openForPerson(profile, "user-1", 5_000);
    expect(h.launched[0].input).toMatchObject({ userDataDir: profile.userDataDir, headless: false });
    expect(await h.sessions.openForPerson(profile, "user-1", 5_000)).toBe(window);
    expect(h.launched).toHaveLength(1);
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "person", closesAt: new Date(1_000_000 + PERSON_WINDOW_LIFETIME_MS).toISOString() });
    // A person's window does not depend on run events.
    expect(h.hasListener()).toBe(false);
    await expect(h.sessions.acquire(run("run-1"), 5_000, { profile })).rejects.toThrow("A person has the saved browser profile open");

    expect(h.scheduled.get(`person:${connectionId}`)?.at).toBe(1_000_000 + PERSON_WINDOW_LIFETIME_MS);
    h.scheduled.get(`person:${connectionId}`)!.run();
    await vi.waitFor(() => expect(h.launched[0].closed).toBe(true));
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });
    expect(h.processRecord.records.size).toBe(0);
  });

  it("deletes the saved profile and its sign-ins when the connection is removed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-browser-removal-"));
    try {
      const directory = (id: string) => path.join(root, id);
      await mkdir(path.join(directory(connectionId), "Default", "Network"), { recursive: true });
      await writeFile(path.join(directory(connectionId), "Default", "Network", "Cookies"), "session");
      const h = harness();
      await h.sessions.acquire(run("run-1"), 5_000, { profile });

      await removeLocalBrowserProfile({ id: connectionId }, h.sessions, directory);
      expect(h.launched[0].closed).toBe(true);
      expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });
      await expect(stat(directory(connectionId))).rejects.toMatchObject({ code: "ENOENT" });
      // A connection that never saved a profile has nothing to delete.
      await expect(removeLocalBrowserProfile({ id: connectionId }, h.sessions, directory)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("registers profile deletion for connection removal", () => {
    const provider = nativeProviderCatalogFor({ transport: "rest_api",
      config: { sourceTemplateKey: LOCAL_BROWSER_SLUG, connectionMethodKey: LOCAL_BROWSER_METHOD, url: LOCAL_BROWSER_CONNECTION_URL } });
    expect(provider?.onConnectionRemoved).toBe(removeLocalBrowserProfile);
  });

  it("cancels the deadline when the person closes the window", async () => {
    const h = harness();
    await h.sessions.openForPerson(profile, "user-1", 5_000);
    h.launched[0].exitUnexpectedly();
    expect(h.scheduled.size).toBe(0);
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });

    await h.sessions.openForPerson(profile, "user-1", 5_000);
    expect(await h.sessions.closeForPerson(connectionId)).toBe(true);
    expect(h.launched[1].closed).toBe(true);
    expect(h.scheduled.size).toBe(0);
    expect(await h.sessions.closeForPerson(connectionId)).toBe(false);
  });
});

describe("Local Browser actions", () => {
  it("drives the run's browser from navigation to close", async () => {
    const h = harness();
    expect(await h.call("browser_navigate", { url: "http://localhost:3000/login" }))
      .toEqual({ url: "http://localhost:3000/login", title: "Title of http://localhost:3000/login", profile: "fresh",
        signIn: expect.stringContaining("sign-ins are lost when the browser closes") });
    expect(await h.call("browser_snapshot")).toMatchObject({ snapshot: expect.stringContaining("button \"Sign in\""), truncated: false });
    await h.call("browser_type", { selector: "role=textbox[name=\"Email\"]", text: "qa@example.com", submit: true });
    await h.call("browser_click", { selector: "text=Continue" });
    const shot = await h.call("browser_screenshot", { fullPage: true }) as { path: string };
    expect(shot.path.replaceAll("\\", "/")).toMatch(/local-browser-test\/run-1\/screenshot-001\.png$/);
    h.launched[0].emitConsole({ kind: "pageerror", level: "error", text: "boom" });
    expect(await h.call("browser_console")).toMatchObject({ entries: [{ kind: "pageerror", text: "boom" }] });
    expect(h.launched[0].actions).toEqual([
      "navigate http://localhost:3000/login",
      "fill role=textbox[name=\"Email\"]=qa@example.com",
      "enter role=textbox[name=\"Email\"]",
      "click text=Continue",
      expect.stringMatching(/^screenshot /),
    ]);
    expect(await h.call("browser_close")).toEqual({ closed: true });
    expect(h.launched[0].closed).toBe(true);
    expect(await h.call("browser_close")).toEqual({ closed: false });
  });

  it("requires navigation before other actions", async () => {
    const h = harness();
    await expect(h.call("browser_snapshot")).rejects.toMatchObject({ status: 409, details: { code: "local_browser_not_open" } });
    expect(h.launched).toHaveLength(0);
  });

  it("refuses public deployments, foreign connections, calls outside a run and invalid arguments", async () => {
    const h = harness();
    await expect(h.call("browser_navigate", { url: "https://example.com" }, {}, { deploymentExposure: "public" }))
      .rejects.toMatchObject({ status: 403, details: { code: "local_browser_public_deployment" } });
    await expect(h.call("browser_navigate", { url: "https://example.com" }, { companyId: "company-b" }))
      .rejects.toMatchObject({ status: 404 });
    await expect(h.call("browser_navigate", { url: "https://example.com" }, { runId: null }))
      .rejects.toMatchObject({ status: 409, details: { code: "local_browser_run_required" } });
    await expect(h.call("browser_navigate", { url: "file:///C:/Windows/win.ini" }))
      .rejects.toMatchObject({ status: 422, details: { code: "local_browser_arguments_invalid" } });
    await expect(h.call("browser_navigate", { url: "https://example.com", script: "alert(1)" }))
      .rejects.toMatchObject({ status: 422 });
    await expect(h.call("browser_evaluate", { expression: "1" })).rejects.toMatchObject({ status: 404 });
    expect(h.launched).toHaveLength(0);
  });

  it("reports timeouts and a missing Chrome as clear errors", async () => {
    const h = harness();
    await h.call("browser_navigate", { url: "https://example.com" });
    await expect(h.call("browser_click", { selector: "missing" }))
      .rejects.toMatchObject({ status: 504, message: expect.stringContaining("Timeout 1000ms exceeded") });
    const missing = harness({ failWith: new LocalBrowserLaunchError("Google Chrome is not installed", "local_browser_chrome_missing") });
    await expect(missing.call("browser_navigate", { url: "https://example.com" }))
      .rejects.toMatchObject({ status: 503, details: { code: "local_browser_chrome_missing" } });
    expect(missing.sessions.size()).toBe(0);
  });
});

describe("Local Browser Chrome environment", () => {
  it("gives Chrome on Windows the account's real profile folder, whatever CorpForge's own USERPROFILE is", () => {
    const env = chromeEnvironment({ USERPROFILE: "C:\\Temp\\isolated-home", HOME: "C:\\Temp\\isolated-home", PATH: "C:\\bin" },
      "win32", () => "C:\\Users\\person");
    expect(env).toEqual({ USERPROFILE: "C:\\Users\\person", HOME: "C:\\Users\\person", PATH: "C:\\bin" });
  });

  it("keeps the environment unchanged elsewhere or when the account folder is unknown", () => {
    expect(chromeEnvironment({ HOME: "/tmp/home" }, "linux", () => "/home/person")).toEqual({ HOME: "/tmp/home" });
    expect(chromeEnvironment({ USERPROFILE: "C:\\Temp\\home" }, "win32", () => { throw new Error("no account"); }))
      .toEqual({ USERPROFILE: "C:\\Temp\\home" });
  });
});

describe("Local Browser orphan cleanup", () => {
  const record = (pid: number) => ({ pid, serviceKey: `key-${pid}` }) as unknown as LocalServiceRegistryRecord;

  it("recognises only a Chrome started by Playwright", () => {
    expect(isPlaywrightChromeCommandLine("chrome.exe --remote-debugging-pipe --user-data-dir=C:\\Temp\\playwright_chromiumdev_profile-abc")).toBe(true);
    expect(isPlaywrightChromeCommandLine("chrome.exe --user-data-dir=C:\\Users\\me\\AppData\\Local\\Google\\Chrome")).toBe(false);
    expect(isPlaywrightChromeCommandLine("notepad.exe")).toBe(false);
    expect(isPlaywrightChromeCommandLine("chrome.exe --remote-debugging-pipe --user-data-dir=C:\\Users\\me\\.corpforge\\instances\\default\\local-browser\\profiles\\0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10")).toBe(true);
    expect(isPlaywrightChromeCommandLine("chrome.exe --user-data-dir=C:\\x\\local-browser\\profiles\\0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10")).toBe(false);
  });

  it("stops recorded browsers that still match, never a reused process id, and clears the records", async () => {
    const removed: string[] = [];
    const terminate = vi.fn(async () => undefined);
    const lines: Record<number, string> = {
      1: "chrome.exe --remote-debugging-pipe --user-data-dir=C:\\Temp\\playwright_chromiumdev_profile-1",
      2: "C:\\Windows\\notepad.exe",
    };
    const result = await reapOrphanedLocalBrowsers({
      list: async () => [record(1), record(2), record(3)],
      remove: async (key) => { removed.push(key); },
      alive: (pid) => pid !== 3,
      commandLine: async (pid) => lines[pid] ?? null,
      terminate,
    });
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith({ pid: 1, processGroupId: null });
    expect(removed).toEqual(["key-1", "key-2", "key-3"]);
    expect(result).toEqual({ stopped: 1, cleared: 3 });
  });

  it("keeps a record to retry when the browser cannot be stopped", async () => {
    const removed: string[] = [];
    const result = await reapOrphanedLocalBrowsers({
      list: async () => [record(1)],
      remove: async (key) => { removed.push(key); },
      alive: () => true,
      commandLine: async () => "chrome --remote-debugging-pipe playwright_chromiumdev_profile-1",
      terminate: async () => { throw new Error("still running"); },
    });
    expect(removed).toEqual([]);
    expect(result).toEqual({ stopped: 0, cleared: 0 });
  });
});
