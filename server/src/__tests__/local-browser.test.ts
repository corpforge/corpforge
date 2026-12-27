import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@corpforge/shared";
import { nativeProviderCatalogFor } from "../services/native-provider-catalogs.js";
import {
  LOCAL_BROWSER_CONNECTION_URL, LOCAL_BROWSER_METHOD, LOCAL_BROWSER_SLUG, LOCAL_BROWSER_TOOLS, isLocalBrowserConnection, localBrowserRisk,
} from "../services/connectors/local-browser/catalog.js";
import { executeLocalBrowserTool, LOCAL_BROWSER_REFUSAL_CODES, removeLocalBrowserProfile } from "../services/connectors/local-browser/client.js";
import { LocalBrowserLaunchError, chromeEnvironment } from "../services/connectors/local-browser/launcher.js";
import { isPlaywrightChromeCommandLine, reapOrphanedLocalBrowsers } from "../services/connectors/local-browser/orphans.js";
import { localBrowserExclusiveSites, localBrowserProfileFor, localBrowserProfileMode, localBrowserSharing } from "../services/connectors/local-browser/profiles.js";
import { PERSON_WINDOW_LIFETIME_MS, createLocalBrowserSessions, type LocalBrowserSessionsDeps } from "../services/connectors/local-browser/sessions.js";
import type { LocalServiceRegistryRecord } from "../services/local-service-supervisor.js";
import { fakeLauncher, fakeProcessRecord, fakeSavedSessionStore } from "./helpers/local-browser.js";

const companyId = "company-a";
const agentId = "agent-a";

function harness(options: Parameters<typeof fakeLauncher>[0] = {}, deps: Partial<LocalBrowserSessionsDeps> = {}) {
  const { launcher, launched, foldersRead } = fakeLauncher(options);
  const { store, saved } = fakeSavedSessionStore();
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
    scheduler, now: () => 1_000_000, store, ...deps,
  });
  const runStatus = (runId: string, status: string) => listener?.({
    id: 1, companyId, type: "heartbeat.run.status", createdAt: new Date().toISOString(), payload: { runId, status },
  } as LiveEvent);
  const call = (toolName: string, parameters: unknown = {}, binding: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    executeLocalBrowserTool({
      binding: { companyId, agentId, runId: "run-1", issueId: "issue-1", ...binding },
      connection: { companyId }, toolName, parameters, deploymentExposure: "private", ...extra,
    } as Parameters<typeof executeLocalBrowserTool>[0], sessions);
  return { sessions, launched, foldersRead, saved, processRecord, subscribe, runStatus, call, scheduled, hasListener: () => listener !== null };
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
    expect(handed).toEqual({ closesAt: 1_000_000 + PERSON_WINDOW_LIFETIME_MS, reopened: false, pageLoaded: true });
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
    const profile = { key: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId, userDataDir: path.join(os.tmpdir(), "local-browser-handover-tests"),
      sharing: "one" as const, exclusiveSites: [] };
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
    const profile = { key: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId, userDataDir: path.join(os.tmpdir(), "local-browser-handover-tests"),
      sharing: "one" as const, exclusiveSites: [] };
    await h.sessions.acquire(owner, 5_000, { profile });
    await h.sessions.handOver(owner, "Sign in.");
    expect(await h.sessions.closeForPerson(profile.key)).toBe(true);
    expect(onHandoverClosed).toHaveBeenCalledWith(expect.objectContaining({ reason: "closed" }));
    expect(h.sessions.profileState(profile.key)).toEqual({ state: "closed" });
  });

  it("closes a handed-over window without waking the agent when the connection is removed", async () => {
    const { h, onHandoverClosed } = visible();
    const profile = { key: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", companyId, userDataDir: path.join(os.tmpdir(), "local-browser-handover-tests"),
      sharing: "one" as const, exclusiveSites: [] };
    await h.sessions.acquire(owner, 5_000, { profile });
    await h.sessions.handOver(owner, "Sign in.");
    expect(await h.sessions.closeProfile(profile.key)).toBe(true);
    expect(h.launched[0].closed).toBe(true);
    expect(onHandoverClosed).not.toHaveBeenCalled();
    expect(h.scheduled.size).toBe(0);
    expect(await h.sessions.closeProfile(profile.key)).toBe(false);
  });
});

describe("Local Browser hidden work and its hand-over window", () => {
  const owner = { companyId, agentId, runId: "run-1", issueId: "issue-1" };
  const connectionId = "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10";
  const pageUrl = "https://bank.test/login?next=%2Faccounts#form";
  const savedConnection = { id: connectionId, companyId, config: { methodConfig: { profile: "saved", exclusiveSites: "bank.test" } } };
  const oneAtATime = { id: connectionId, companyId, config: { methodConfig: { profile: "saved", sharing: "one" } } };
  const session = { name: "sid", value: "s1", domain: "bank.test" };

  afterEach(() => { vi.unstubAllEnvs(); });

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { open, opened };
  }

  function hidden(options: Parameters<typeof fakeLauncher>[0] = {}) {
    const onHandoverClosed = vi.fn();
    const onProfileFree = vi.fn();
    const h = harness(options, { headless: () => undefined, onHandoverClosed, onProfileFree });
    return { ...h, onHandoverClosed, onProfileFree };
  }

  const pids = (h: ReturnType<typeof hidden>) => [...h.processRecord.records.values()].map(record => record.pid);
  const handOver = (h: ReturnType<typeof hidden>, extra: Record<string, unknown> = {}) =>
    h.call("browser_hand_over", { message: "Inicia sesión y cierra la ventana." }, {}, extra) as Promise<Record<string, unknown>>;

  it.each([
    { value: undefined, startsHidden: true, windows: [true, false] },
    { value: "false", startsHidden: false, windows: [false] },
    { value: "true", startsHidden: true, windows: [true] },
  ])("follows CORPFORGE_LOCAL_BROWSER_HEADLESS=$value", async ({ value, startsHidden, windows }) => {
    vi.stubEnv("CORPFORGE_LOCAL_BROWSER_HEADLESS", value);
    const h = harness({}, { headless: undefined });
    await h.call("browser_navigate", { url: pageUrl });
    expect(h.launched[0].input.headless).toBe(startsHidden);
    const handed = h.call("browser_hand_over", { message: "Sign in." });
    if (value === "true") await expect(handed).rejects.toMatchObject({ status: 409, details: { code: "local_browser_handover_hidden" } });
    else await expect(handed).resolves.toMatchObject({ handedOver: true });
    expect(h.launched.map(browser => browser.input.headless)).toEqual(windows);
  });

  it.each([
    { profile: "fresh", connection: { companyId } },
    { profile: "saved", connection: savedConnection },
  ])("opens a window on the same page and session with a $profile profile and closes the hidden browser first", async ({ profile, connection }) => {
    const hiddenClosedBeforeLoading: boolean[] = [];
    const h = hidden({ beforeNavigate: (_url, input) => { if (!input.headless) hiddenClosedBeforeLoading.push(h.launched[0].closed); } });
    await h.call("browser_navigate", { url: pageUrl }, {}, { connection });
    h.launched[0].setCookie(session);
    h.launched[0].state.origins = [{ origin: "https://bank.test", localStorage: [{ name: "token", value: "t1" }] }];
    const expected = JSON.parse(JSON.stringify(h.launched[0].state));

    const result = await handOver(h, { connection });
    expect(result).toMatchObject({ url: pageUrl, handedOver: true, pageLoaded: true });
    expect(result.next).toContain("IndexedDB");
    expect(h.launched).toHaveLength(2);
    expect(h.launched[1].input).toMatchObject({ headless: false, storageState: expected });
    expect(h.launched[1].actions).toEqual([`navigate ${pageUrl}`]);
    expect(hiddenClosedBeforeLoading).toEqual([true]);
    expect(pids(h)).toEqual([h.launched[1].pid]);
    expect(h.onHandoverClosed).not.toHaveBeenCalled();
    expect(h.onProfileFree).not.toHaveBeenCalled();

    if (profile === "saved") {
      expect(h.saved.get(connectionId)?.state).toEqual(expected);
      await expect(h.call("browser_navigate", { url: pageUrl }, { runId: "run-2", issueId: "issue-2" }, { connection }))
        .rejects.toMatchObject({ details: { code: "local_browser_site_busy" } });
      await h.call("browser_close", {}, { runId: "run-2" });
    }
    h.runStatus("run-1", "succeeded");
    expect(h.launched[1].closed).toBe(false);
    expect(h.scheduled.get("handover:run-1")?.at).toBe(1_000_000 + PERSON_WINDOW_LIFETIME_MS);

    h.launched[1].setCookie({ ...session, value: "signed-in" });
    await h.launched[1].closeLastTab();
    expect(h.onHandoverClosed).toHaveBeenCalledTimes(1);
    expect(h.onHandoverClosed).toHaveBeenCalledWith(expect.objectContaining({ owner, url: pageUrl, reason: "closed" }));
    expect(h.sessions.size()).toBe(0);
    await vi.waitFor(() => expect(pids(h)).toEqual([]));
    if (profile === "saved") {
      expect(h.saved.get(connectionId)?.state.cookies.map(cookie => cookie.value)).toEqual(["signed-in"]);
      expect(h.onProfileFree).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps the whole profile held from the hidden browser to the window", async () => {
    const h = hidden();
    await h.call("browser_navigate", { url: pageUrl }, {}, { connection: oneAtATime });
    await handOver(h, { connection: oneAtATime });
    expect(h.sessions.profileState(connectionId)).toMatchObject({ state: "person" });
    await expect(h.call("browser_navigate", { url: pageUrl }, { runId: "run-2" }, { connection: oneAtATime }))
      .rejects.toMatchObject({ details: { code: "local_browser_profile_busy" } });
  });

  it("saves nothing from the hidden browser once its session was read for the window", async () => {
    const launch = gate();
    const h = hidden({ beforeLaunch: input => (input.headless ? undefined : launch.opened) });
    await h.call("browser_navigate", { url: pageUrl }, {}, { connection: savedConnection });
    h.launched[0].setCookie(session);
    const hiddenPage = h.sessions.current(owner)!.browser.page;
    const handed = handOver(h, { connection: savedConnection });
    await vi.waitFor(() => expect(h.saved.get(connectionId)?.state.cookies).toHaveLength(1));
    h.launched[0].setCookie({ ...session, value: "too-late" });
    await hiddenPage.navigate("https://bank.test/refresh", 1_000);
    launch.open();
    await handed;
    expect(h.saved.get(connectionId)?.state.cookies.map(cookie => cookie.value)).toEqual(["s1"]);
  });

  it("keeps the hidden browser, its locks and its saves when the window cannot open", async () => {
    const h = hidden({ beforeLaunch: input => {
      if (!input.headless) throw new LocalBrowserLaunchError("CorpForge could not start Google Chrome on this computer.", "local_browser_launch_failed");
    } });
    await h.call("browser_navigate", { url: pageUrl }, {}, { connection: savedConnection });
    await expect(handOver(h, { connection: savedConnection })).rejects.toMatchObject({
      status: 503, message: expect.stringContaining("still open"), details: { code: "local_browser_handover_failed" },
    });
    expect(h.launched[0].closed).toBe(false);
    expect(pids(h)).toEqual([h.launched[0].pid]);
    expect(h.scheduled.size).toBe(0);
    expect(await h.call("browser_snapshot")).toMatchObject({ url: pageUrl });
    await expect(h.call("browser_navigate", { url: pageUrl }, { runId: "run-2" }, { connection: savedConnection }))
      .rejects.toMatchObject({ details: { code: "local_browser_site_busy" } });
    await h.call("browser_close", {}, { runId: "run-2" });
    h.launched[0].setCookie(session);
    await h.call("browser_navigate", { url: "https://bank.test/next" }, {}, { connection: savedConnection });
    await vi.waitFor(() => expect(h.saved.get(connectionId)?.state.cookies).toHaveLength(1));
    h.runStatus("run-1", "succeeded");
    await vi.waitFor(() => expect(h.sessions.size()).toBe(0));
    expect(h.onHandoverClosed).not.toHaveBeenCalled();
  });

  it("keeps the hidden browser when its session cannot be read", async () => {
    const h = hidden();
    await h.call("browser_navigate", { url: pageUrl });
    h.launched[0].storageState = async () => { throw new Error("no answer"); };
    await expect(handOver(h)).rejects.toMatchObject({ details: { code: "local_browser_handover_failed" } });
    expect(h.launched).toHaveLength(1);
    expect(await h.call("browser_snapshot")).toMatchObject({ url: pageUrl });
  });

  it("closes a window that opens after the action's deadline and keeps the hidden browser", async () => {
    const launch = gate();
    const h = hidden({ beforeLaunch: input => (input.headless ? undefined : launch.opened) });
    await h.call("browser_navigate", { url: pageUrl });
    const startedAt = Date.now();
    await expect(handOver(h, { deadlineAt: startedAt + 2_600 })).rejects.toMatchObject({ details: { code: "local_browser_handover_failed" } });
    expect(Date.now() - startedAt).toBeLessThan(2_600);
    launch.open();
    await vi.waitFor(() => expect(h.launched[1]?.closed).toBe(true));
    await vi.waitFor(() => expect(pids(h)).toEqual([h.launched[0].pid]));
    expect(await h.call("browser_snapshot")).toMatchObject({ url: pageUrl });
  });

  it.each([
    { name: "fails to load", load: () => { throw new Error("net::ERR_CONNECTION_REFUSED"); } },
    { name: "never finishes loading", load: () => new Promise<void>(() => undefined) },
  ])("hands the window over within the deadline when the page $name", async ({ load }) => {
    const h = hidden({ beforeNavigate: (_url, input) => (input.headless ? undefined : load()) });
    await h.call("browser_navigate", { url: pageUrl });
    const startedAt = Date.now();
    const result = await handOver(h, { deadlineAt: startedAt + 2_600 });
    expect(Date.now() - startedAt).toBeLessThan(2_600);
    expect(result).toMatchObject({ handedOver: true, pageLoaded: false, next: expect.stringContaining(pageUrl) });
    expect(h.launched.map(browser => browser.closed)).toEqual([true, false]);
    expect(pids(h)).toEqual([h.launched[1].pid]);
  });

  it("does not wait past the deadline for a hidden browser that is slow to close, and shutdown waits for it", async () => {
    const close = gate();
    const h = hidden({ beforeClose: input => (input.headless ? close.opened : undefined) });
    await h.call("browser_navigate", { url: pageUrl });
    const startedAt = Date.now();
    expect(await handOver(h, { deadlineAt: startedAt + 2_600 })).toMatchObject({ handedOver: true });
    expect(Date.now() - startedAt).toBeLessThan(2_600);
    let stopped = false;
    const stopping = h.sessions.closeAll().then(() => { stopped = true; });
    await vi.waitFor(() => expect(h.launched[1].closed).toBe(true));
    expect(stopped).toBe(false);
    close.open();
    await stopping;
    expect(h.launched[0].closed).toBe(true);
    expect(pids(h)).toEqual([]);
  });

  it("refuses the run's other actions while its window opens", async () => {
    const launch = gate();
    const h = hidden({ beforeLaunch: input => (input.headless ? undefined : launch.opened) });
    await h.call("browser_navigate", { url: pageUrl });
    const handed = handOver(h);
    await vi.waitFor(() => expect(() => h.sessions.current(owner)).toThrow());
    for (const [tool, parameters] of [["browser_navigate", { url: "https://bank.test/other" }], ["browser_click", { selector: "a" }],
      ["browser_close", {}], ["browser_hand_over", { message: "Again." }]] as const) {
      await expect(h.call(tool, parameters)).rejects.toMatchObject({ status: 409, details: { code: "local_browser_handing_over" } });
    }
    expect(LOCAL_BROWSER_REFUSAL_CODES).toContain("local_browser_handing_over");
    launch.open();
    await handed;
    expect(h.launched[0].actions).toEqual([`navigate ${pageUrl}`]);
    expect(h.launched).toHaveLength(2);
  });

  it("does not report a click that was already running when the hand-over started as a refusal", async () => {
    const launch = gate();
    const click = gate();
    const h = hidden({ beforeLaunch: input => (input.headless ? undefined : launch.opened) });
    await h.call("browser_navigate", { url: pageUrl });
    h.launched[0].page.click = () => click.opened;
    const clicked = expect(h.call("browser_click", { selector: "a" })).rejects.toMatchObject({
      status: 409, details: { code: "local_browser_handing_over_after_action" },
    });
    const handed = handOver(h);
    await vi.waitFor(() => expect(() => h.sessions.current(owner)).toThrow());
    click.open();
    await clicked;
    expect(LOCAL_BROWSER_REFUSAL_CODES).not.toContain("local_browser_handing_over_after_action");
    launch.open();
    await handed;
  });

  it.each([
    { how: "Chrome exits", reason: "closed", close: async (h: ReturnType<typeof hidden>) => { h.launched[1].exitUnexpectedly(); } },
    { how: "the Apps panel closes it", reason: "closed", close: (h: ReturnType<typeof hidden>) => h.sessions.closeForPerson(connectionId) },
  ])("reports the handed-over page once when $how before the page loads", async ({ close, reason }) => {
    const load = gate();
    const h = hidden({ beforeNavigate: (_url, input) => (input.headless ? undefined : load.opened) });
    await h.call("browser_navigate", { url: pageUrl }, {}, { connection: savedConnection });
    const handed = handOver(h, { connection: savedConnection });
    await vi.waitFor(() => expect(h.scheduled.size).toBe(1));
    expect(h.launched[1].page.url()).toBe("about:blank");
    await close(h);
    load.open();
    await handed;
    expect(h.onHandoverClosed.mock.calls).toEqual([[expect.objectContaining({ owner, url: pageUrl, reason })]]);
  });

  it.each([
    { name: "failed to load and the person closes it", shown: "chrome-error://chromewebdata/", reason: "closed" },
    { name: "never loaded and its deadline passes", shown: "about:blank", reason: "timed_out" },
  ])("reports the handed-over page once when the window $name", async ({ shown, reason }) => {
    const h = hidden({ beforeNavigate: (_url, input) => { if (!input.headless) throw new Error("net::ERR_CONNECTION_REFUSED"); } });
    await h.call("browser_navigate", { url: pageUrl });
    expect(await handOver(h)).toMatchObject({ pageLoaded: false });
    h.launched[1].page.url = () => shown;
    if (reason === "timed_out") h.scheduled.get("handover:run-1")!.run();
    else await h.launched[1].closeLastTab();
    await vi.waitFor(() => expect(h.sessions.size()).toBe(0));
    await vi.waitFor(() => expect(h.onHandoverClosed).toHaveBeenCalled());
    expect(h.onHandoverClosed.mock.calls).toEqual([[expect.objectContaining({ owner, url: pageUrl, reason })]]);
  });

  it.each(["closed", "timed_out"])("reports the page the person moved to when the window is %s", async (reason) => {
    const h = hidden();
    await h.call("browser_navigate", { url: pageUrl });
    await handOver(h);
    await h.launched[1].page.navigate("http://other.test/accounts", 1_000);
    if (reason === "timed_out") h.scheduled.get("handover:run-1")!.run();
    else await h.launched[1].closeLastTab();
    await vi.waitFor(() => expect(h.onHandoverClosed).toHaveBeenCalled());
    expect(h.onHandoverClosed.mock.calls).toEqual([[expect.objectContaining({ url: "http://other.test/accounts", reason })]]);
  });

  it.each([
    { name: "the run ends", waits: false, stop: async (h: ReturnType<typeof hidden>) => { h.runStatus("run-1", "cancelled"); } },
    { name: "the server shuts down", waits: true, stop: (h: ReturnType<typeof hidden>) => h.sessions.closeAll() },
    { name: "the connection is removed", waits: true, stop: (h: ReturnType<typeof hidden>) => h.sessions.closeProfile(connectionId) },
  ])("leaves no browser, record or lock when $name while the window opens", async ({ stop, waits }) => {
    const launch = gate();
    const h = hidden({ beforeLaunch: input => (input.headless ? undefined : launch.opened) });
    await h.call("browser_navigate", { url: pageUrl }, {}, { connection: savedConnection });
    const handed = handOver(h, { connection: savedConnection });
    const refused = expect(handed).rejects.toMatchObject({ status: 409, details: { code: "local_browser_run_ended" } });
    await vi.waitFor(() => expect(() => h.sessions.current(owner)).toThrow());
    const stopping = stop(h);
    await vi.waitFor(() => expect(h.launched[0].closed).toBe(true));
    expect(h.hasListener()).toBe(false);
    launch.open();
    await stopping;
    if (waits) expect(h.launched[1].closed).toBe(true);
    await refused;
    expect(h.launched.map(browser => browser.closed)).toEqual([true, true]);
    expect(pids(h)).toEqual([]);
    expect(h.sessions.size()).toBe(0);
    expect(h.scheduled.size).toBe(0);
    expect(h.onHandoverClosed).not.toHaveBeenCalled();
    await h.call("browser_navigate", { url: pageUrl }, { runId: "run-2" }, { connection: savedConnection });
  });

  it.each([
    { name: "the server shuts down", stop: (h: ReturnType<typeof hidden>) => h.sessions.closeAll() },
    { name: "the connection is removed", stop: (h: ReturnType<typeof hidden>) => h.sessions.closeProfile(connectionId) },
  ])("closes the window without waking the agent when $name while its page loads", async ({ stop }) => {
    const load = gate();
    const h = hidden({ beforeNavigate: (_url, input) => (input.headless ? undefined : load.opened) });
    await h.call("browser_navigate", { url: pageUrl }, {}, { connection: savedConnection });
    const handed = handOver(h, { connection: savedConnection });
    await vi.waitFor(() => expect(h.scheduled.size).toBe(1));
    await stop(h);
    load.open();
    await handed;
    expect(h.launched.map(browser => browser.closed)).toEqual([true, true]);
    expect(pids(h)).toEqual([]);
    expect(h.sessions.size()).toBe(0);
    expect(h.scheduled.size).toBe(0);
    expect(h.onHandoverClosed).not.toHaveBeenCalled();
  });

  it("keeps the hidden browser when the new window closes before it is handed over", async () => {
    const h = hidden();
    await h.call("browser_navigate", { url: pageUrl });
    const record = h.processRecord.record;
    h.processRecord.record = async (input) => { h.launched[1].exitUnexpectedly(); return record(input); };
    await expect(handOver(h)).rejects.toMatchObject({ details: { code: "local_browser_handover_failed" } });
    expect(await h.call("browser_snapshot")).toMatchObject({ url: pageUrl });
    expect(pids(h)).toEqual([h.launched[0].pid]);
  });

  it("tracks every window that one run hands over", async () => {
    const h = hidden();
    for (const url of ["https://one.test/", "https://two.test/"]) {
      await h.call("browser_navigate", { url });
      await handOver(h);
    }
    expect(h.scheduled.size).toBe(2);
    h.launched[1].exitUnexpectedly();
    h.launched[3].exitUnexpectedly();
    expect(h.onHandoverClosed.mock.calls.map(([closed]) => closed.url)).toEqual(["https://one.test/", "https://two.test/"]);
    expect(h.sessions.size()).toBe(0);
    expect(h.scheduled.size).toBe(0);
  });
});

describe("Local Browser saved profiles", () => {
  const profileRoot = path.join(os.tmpdir(), "local-browser-profile-tests");
  const connectionId = "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10";
  const savedConnection = { id: connectionId, companyId, config: { methodConfig: { profile: "saved" } } };
  const profile = localBrowserProfileFor(savedConnection, () => profileRoot)!;
  const oneAtATime = { ...profile, sharing: "one" as const };
  const run = (runId: string, issueId: string | null = null) => ({ companyId, agentId, runId, issueId });
  const signedIn = { state: { cookies: [{ name: "sid", value: "s1", domain: "bank.test", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" as const }], origins: [] }, rotatingSites: [] };
  const savedHarness = (deps: Partial<LocalBrowserSessionsDeps> = {}, options: Parameters<typeof fakeLauncher>[0] = {}) => {
    const { store, saved } = fakeSavedSessionStore({ [connectionId]: signedIn });
    const onProfileFree = vi.fn();
    const h = harness(options, { store, onProfileFree, ...deps });
    return { ...h, saved, onProfileFree };
  };
  const cookie = (saved: Map<string, { state: { cookies: Array<{ name: string; value: string }> } }>, name: string) =>
    saved.get(connectionId)?.state.cookies.find(entry => entry.name === name)?.value;

  it("reads the profile, sharing and exclusive sites from the connection", () => {
    expect(localBrowserProfileMode(undefined)).toBe("fresh");
    expect(localBrowserProfileMode({ methodConfig: { profile: "fresh" } })).toBe("fresh");
    expect(localBrowserProfileMode({ methodConfig: { profile: "saved" } })).toBe("saved");
    expect(localBrowserProfileFor({ ...savedConnection, config: {} }, () => profileRoot)).toBeNull();
    expect(profile).toEqual({
      key: connectionId, companyId, userDataDir: path.join(profileRoot, "local-browser", "profiles", connectionId),
      sharing: "parallel", exclusiveSites: [],
    });
    expect(localBrowserSharing({ methodConfig: { sharing: "one" } })).toBe("one");
    expect(localBrowserExclusiveSites({ methodConfig: { exclusiveSites: "https://Bank.test/login, *.mail.test\nbank.test  bad_site!" } }))
      .toEqual(["bank.test", "mail.test"]);
    expect(() => localBrowserProfileFor({ ...savedConnection, id: "../escape" }, () => profileRoot)).toThrow("Invalid");
  });

  it("starts every run signed in from the saved sign-ins, in parallel, and keeps what each one changed", async () => {
    const h = savedHarness();
    const [first, second] = await Promise.all([
      h.sessions.acquire(run("run-1"), 5_000, { profile }), h.sessions.acquire(run("run-2"), 5_000, { profile }),
    ]);
    expect(h.launched).toHaveLength(2);
    for (const browser of h.launched) expect(browser.input).toMatchObject({ headless: true, storageState: signedIn.state });
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });

    h.launched[0].setCookie({ name: "theme", value: "dark", domain: "app.test", httpOnly: false });
    h.launched[1].setCookie({ name: "lang", value: "es", domain: "app.test", httpOnly: false });
    // The second run closes first; the first must not undo its change with the copy it started from.
    h.launched[1].setCookie({ name: "sid", value: "s1", domain: "bank.test", expires: 2_000_000_000 });
    await h.sessions.release(second.key);
    await h.sessions.release(first.key);
    expect(cookie(h.saved, "theme")).toBe("dark");
    expect(cookie(h.saved, "lang")).toBe("es");
    expect(h.saved.get(connectionId)?.state.cookies.find(entry => entry.name === "sid")?.expires).toBe(2_000_000_000);
    expect(h.saved.get(connectionId)?.rotatingSites).toEqual([]);
  });

  it("saves a run's sign-ins after each page it loads, so a server that dies before the browser closes keeps them", async () => {
    const h = savedHarness();
    await h.call("browser_navigate", { url: "https://bank.test/" }, {}, { connection: savedConnection });
    h.launched[0].setCookie({ name: "sid", value: "rotated", domain: "bank.test" });
    await h.call("browser_navigate", { url: "https://bank.test/next" }, {}, { connection: savedConnection });
    // No release: the process is gone before the browser could close.
    await vi.waitFor(() => expect(cookie(h.saved, "sid")).toBe("rotated"));
  });

  it("makes a site exclusive when a run sees its sign-in rotate, and wakes the run that waited for it", async () => {
    const h = savedHarness();
    await h.call("browser_navigate", { url: "https://bank.test/" }, {}, { connection: savedConnection });
    h.launched[0].setCookie({ name: "sid", value: "s2", domain: "bank.test" });
    await h.call("browser_close", {});
    expect(h.saved.get(connectionId)?.rotatingSites).toEqual(["bank.test"]);
    expect(cookie(h.saved, "sid")).toBe("s2");

    await h.call("browser_navigate", { url: "https://www.bank.test/accounts" }, { runId: "run-2" }, { connection: savedConnection });
    const busy = h.call("browser_navigate", { url: "https://bank.test/" }, { runId: "run-3", issueId: "issue-3" }, { connection: savedConnection });
    await expect(busy).rejects.toMatchObject({ status: 409, details: { code: "local_browser_site_busy" } });
    await expect(busy).rejects.toThrow("end your turn");
    // Other sites stay parallel.
    await h.call("browser_navigate", { url: "https://news.test/" }, { runId: "run-3", issueId: "issue-3" }, { connection: savedConnection });

    expect(h.onProfileFree).not.toHaveBeenCalled();
    await h.call("browser_close", {}, { runId: "run-2" });
    expect(h.onProfileFree).toHaveBeenCalledTimes(1);
    expect(h.onProfileFree).toHaveBeenCalledWith({ owner: run("run-3", "issue-3"), site: "bank.test" });
    await h.call("browser_navigate", { url: "https://bank.test/" }, { runId: "run-3", issueId: "issue-3" }, { connection: savedConnection });
  });

  it("keeps listed exclusive sites and their subdomains to one browser at a time and checks pages reached by a click", async () => {
    const h = savedHarness();
    const connection = { ...savedConnection, config: { methodConfig: { profile: "saved", exclusiveSites: "bank.test" } } };
    await h.call("browser_navigate", { url: "https://login.bank.test/" }, {}, { connection });
    await h.call("browser_navigate", { url: "https://news.test/" }, { runId: "run-2" }, { connection });
    await h.sessions.current(run("run-2", "issue-1"))!.browser.page.navigate("https://bank.test/after-click", 1_000);
    await expect(h.call("browser_click", { selector: "a" }, { runId: "run-2" }, { connection }))
      .rejects.toMatchObject({ details: { code: "local_browser_site_busy_after_action" } });
    // The click already reached the site, so this is not a refusal a recovery run may repeat.
    expect(LOCAL_BROWSER_REFUSAL_CODES).toContain("local_browser_site_busy");
    expect(LOCAL_BROWSER_REFUSAL_CODES).not.toContain("local_browser_site_busy_after_action");
    expect(await h.sessions.exclusiveSites(localBrowserProfileFor(connection, () => profileRoot)!))
      .toEqual({ listed: ["bank.test"], detected: [] });
  });

  it("lets one run or person hold the whole profile when the connection shares it one at a time", async () => {
    const h = savedHarness();
    await h.sessions.acquire(run("run-1"), 5_000, { profile: oneAtATime });
    await expect(h.sessions.acquire(run("run-2", "issue-2"), 5_000, { profile: oneAtATime }))
      .rejects.toMatchObject({ code: "local_browser_profile_busy", status: 409 });
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "run" });
    const personRefused = h.sessions.openForPerson(oneAtATime, "user-1", 5_000);
    await expect(personRefused).rejects.toThrow("An agent run is using the saved browser profile. Open the sign-in window after the run finishes.");

    h.runStatus("run-1", "succeeded");
    await vi.waitFor(() => expect(h.launched[0].closed).toBe(true));
    expect(h.onProfileFree).toHaveBeenCalledWith({ owner: run("run-2", "issue-2"), site: null });
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });
    await h.sessions.acquire(run("run-2"), 5_000, { profile: oneAtATime });
    expect(h.launched).toHaveLength(2);
  });

  it("moves sign-ins from the Chrome profile folder an earlier release kept, once", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-browser-import-"));
    try {
      const folderProfile = { ...profile, userDataDir: root };
      await mkdir(path.join(root, "Default"), { recursive: true });
      const { store, saved } = fakeSavedSessionStore();
      const h = harness({ profileFolderState: signedIn.state }, { store });
      await Promise.all([
        h.sessions.acquire(run("run-1"), 5_000, { profile: folderProfile }), h.sessions.acquire(run("run-2"), 5_000, { profile: folderProfile }),
      ]);
      expect(h.foldersRead).toEqual([root]);
      expect(h.launched[1].input.storageState).toEqual(signedIn.state);
      expect(saved.get(connectionId)).toEqual({ state: signedIn.state, rotatingSites: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("tells the agent that sign-ins persist, may be shared, and how a person signs in", async () => {
    const h = savedHarness();
    const result = await h.call("browser_navigate", { url: "http://localhost:3000/" }, {}, { connection: savedConnection }) as Record<string, unknown>;
    expect(result).toMatchObject({ profile: "saved" });
    expect(result.signIn).toContain("browser_hand_over");
    expect(result.signIn).toContain("never ask for the password");
    expect(h.launched[0].input.storageState).toEqual(signedIn.state);
  });

  it("frees the whole profile when a launch fails", async () => {
    const h = savedHarness({}, { failWith: new LocalBrowserLaunchError("missing", "local_browser_chrome_missing") });
    await expect(h.sessions.acquire(run("run-1"), 5_000, { profile: oneAtATime })).rejects.toMatchObject({ code: "local_browser_chrome_missing" });
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });
  });

  it("opens one visible sign-in window that runs share in parallel, saves each page's sign-ins and closes at its deadline", async () => {
    const h = savedHarness();
    const window = await h.sessions.openForPerson(profile, "user-1", 5_000);
    expect(h.launched[0].input).toMatchObject({ headless: false, storageState: signedIn.state });
    expect(await h.sessions.openForPerson(profile, "user-1", 5_000)).toBe(window);
    expect(h.launched).toHaveLength(1);
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "person", closesAt: new Date(1_000_000 + PERSON_WINDOW_LIFETIME_MS).toISOString() });
    // A person's window does not depend on run events, and it does not keep runs out.
    expect(h.hasListener()).toBe(false);
    await h.sessions.acquire(run("run-1"), 5_000, { profile });

    // Signing in again is not a rotation.
    h.launched[0].setCookie({ name: "sid", value: "fresh-sign-in", domain: "bank.test" });
    await window.browser.page.navigate("https://bank.test/dashboard", 1_000);
    await vi.waitFor(() => expect(cookie(h.saved, "sid")).toBe("fresh-sign-in"));
    expect(h.saved.get(connectionId)?.rotatingSites).toEqual([]);

    h.scheduled.get(`person:${connectionId}`)!.run();
    await vi.waitFor(() => expect(h.launched[0].closed).toBe(true));
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });
  });

  it("deletes the saved profile and its sign-ins when the connection is removed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "local-browser-removal-"));
    try {
      const directory = (id: string) => path.join(root, id);
      await mkdir(path.join(directory(connectionId), "Default", "Network"), { recursive: true });
      await writeFile(path.join(directory(connectionId), "Default", "Network", "Cookies"), "session");
      const h = savedHarness();
      await h.sessions.acquire(run("run-1"), 5_000, { profile });
      await h.sessions.acquire(run("run-2"), 5_000, { profile });
      h.launched[0].setCookie({ name: "late", value: "change", domain: "app.test" });

      await removeLocalBrowserProfile({ id: connectionId }, h.sessions, directory);
      expect(h.launched.every(browser => browser.closed)).toBe(true);
      expect(cookie(h.saved, "late")).toBeUndefined();
      expect(h.sessions.size()).toBe(0);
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

  it("saves a person's sign-in that did not load a page when they close the last tab", async () => {
    const h = savedHarness();
    await h.sessions.openForPerson(profile, "user-1", 5_000);
    h.launched[0].setCookie({ name: "sid", value: "signed-in-by-script", domain: "bank.test" });
    await h.launched[0].closeLastTab();
    expect(cookie(h.saved, "sid")).toBe("signed-in-by-script");
    expect(h.sessions.profileState(connectionId)).toEqual({ state: "closed" });
  });

  it("cancels the deadline when the person closes the window", async () => {
    const h = savedHarness();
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
