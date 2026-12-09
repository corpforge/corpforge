import fs from "node:fs/promises";
import path from "node:path";
import type { LiveEvent } from "@corpforge/shared";
import { resolveCorpforgeInstanceRoot } from "../../../home-paths.js";
import { subscribeAllCompanyLiveEvents } from "../../live-events.js";
import type { BrowserConsoleEntry, LaunchedLocalBrowser, LocalBrowserLauncher } from "./launcher.js";
import { localBrowserProcessRecord, type LocalBrowserProcessRecord } from "./orphans.js";

/** Run statuses after which a run will never call a tool again. */
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "interrupted", "failed", "cancelled", "timed_out"]);
const MAX_CONSOLE_ENTRIES = 200;

export interface LocalBrowserOwner {
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string | null;
}

export interface LocalBrowserSession {
  owner: LocalBrowserOwner;
  browser: LaunchedLocalBrowser;
  console: BrowserConsoleEntry[];
  screenshotDirectory: string;
  screenshotCount: number;
}

export class LocalBrowserSessionError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = "LocalBrowserSessionError";
  }
}

export interface LocalBrowserSessionsDeps {
  launcher: LocalBrowserLauncher;
  headless?: () => boolean;
  processRecord?: LocalBrowserProcessRecord;
  subscribe?: (listener: (event: LiveEvent) => void) => () => void;
  screenshotRoot?: () => string;
}

/**
 * One browser per heartbeat run, kept in this server process.
 *
 * Lifecycle is event-driven: a browser starts on the run's first tool call and
 * stops when the agent closes it, when the run reaches a terminal status, or
 * when the browser exits. While no browser is open nothing is subscribed and
 * nothing is scheduled.
 */
export function createLocalBrowserSessions(deps: LocalBrowserSessionsDeps) {
  const sessions = new Map<string, LocalBrowserSession>();
  const launching = new Map<string, Promise<LocalBrowserSession>>();
  const processRecord = deps.processRecord ?? localBrowserProcessRecord;
  const subscribe = deps.subscribe ?? subscribeAllCompanyLiveEvents;
  const screenshotRoot = deps.screenshotRoot ?? (() => path.join(resolveCorpforgeInstanceRoot(), "local-browser", "screenshots"));
  const headless = deps.headless ?? (() => process.env.CORPFORGE_LOCAL_BROWSER_HEADLESS === "true");
  const registryKeys = new Map<string, string>();
  let unsubscribe: (() => void) | null = null;

  function onLiveEvent(event: LiveEvent) {
    if (event.type !== "heartbeat.run.status") return;
    const runId = event.payload.runId;
    if (typeof runId !== "string" || !TERMINAL_RUN_STATUSES.has(String(event.payload.status))) return;
    if (sessions.has(runId) || launching.has(runId)) void release(runId).catch(() => undefined);
  }

  function updateSubscription() {
    const active = sessions.size + launching.size > 0;
    if (active && !unsubscribe) unsubscribe = subscribe(onLiveEvent);
    if (!active && unsubscribe) { unsubscribe(); unsubscribe = null; }
  }

  function assertSameOwner(session: LocalBrowserSession, owner: LocalBrowserOwner) {
    if (session.owner.companyId !== owner.companyId || session.owner.agentId !== owner.agentId) {
      throw new LocalBrowserSessionError("This browser belongs to another run.", 404, "local_browser_session_not_found");
    }
  }

  async function launch(owner: LocalBrowserOwner, timeoutMs: number): Promise<LocalBrowserSession> {
    const browser = await deps.launcher.launch({ headless: headless(), timeoutMs });
    const session: LocalBrowserSession = {
      owner, browser, console: [], screenshotCount: 0,
      screenshotDirectory: path.join(screenshotRoot(), owner.runId),
    };
    browser.onConsole((entry) => {
      session.console.push(entry);
      if (session.console.length > MAX_CONSOLE_ENTRIES) session.console.splice(0, session.console.length - MAX_CONSOLE_ENTRIES);
    });
    browser.onExit(() => {
      if (sessions.get(owner.runId) !== session) return;
      sessions.delete(owner.runId);
      void forgetProcess(owner.runId);
      updateSubscription();
    });
    if (browser.pid) {
      try { registryKeys.set(owner.runId, await processRecord.record({ runId: owner.runId, companyId: owner.companyId, pid: browser.pid })); }
      catch { /* The browser still works; only crash recovery loses this record. */ }
    }
    return session;
  }

  async function forgetProcess(runId: string) {
    const key = registryKeys.get(runId);
    if (!key) return;
    registryKeys.delete(runId);
    await processRecord.forget(key).catch(() => undefined);
  }

  /** Returns the run's browser, starting it on first use. */
  async function acquire(owner: LocalBrowserOwner, timeoutMs: number): Promise<LocalBrowserSession> {
    const existing = sessions.get(owner.runId);
    if (existing) { assertSameOwner(existing, owner); return existing; }
    const pending = launching.get(owner.runId);
    if (pending) { const session = await pending; assertSameOwner(session, owner); return session; }
    const started = launch(owner, timeoutMs);
    launching.set(owner.runId, started);
    updateSubscription();
    try {
      const session = await started;
      if (launching.get(owner.runId) !== started) {
        // The run ended while the browser was starting.
        await session.browser.close().catch(() => undefined);
        await forgetProcess(owner.runId);
        throw new LocalBrowserSessionError("The run ended before its browser started.", 409, "local_browser_run_ended");
      }
      sessions.set(owner.runId, session);
      return session;
    } finally {
      if (launching.get(owner.runId) === started) launching.delete(owner.runId);
      updateSubscription();
    }
  }

  /** Returns the run's open browser without starting one. */
  function current(owner: LocalBrowserOwner): LocalBrowserSession | null {
    const session = sessions.get(owner.runId) ?? null;
    if (session) assertSameOwner(session, owner);
    return session;
  }

  /** Closes the run's browser. Closing an absent browser is not an error. */
  async function release(runId: string): Promise<boolean> {
    launching.delete(runId);
    const session = sessions.get(runId);
    sessions.delete(runId);
    updateSubscription();
    if (!session) return false;
    try { await session.browser.close(); }
    finally { await forgetProcess(runId); }
    return true;
  }

  async function nextScreenshotPath(session: LocalBrowserSession): Promise<string> {
    await fs.mkdir(session.screenshotDirectory, { recursive: true });
    session.screenshotCount += 1;
    return path.join(session.screenshotDirectory, `screenshot-${String(session.screenshotCount).padStart(3, "0")}.png`);
  }

  async function closeAll(): Promise<void> {
    await Promise.allSettled([...sessions.keys()].map(runId => release(runId)));
  }

  return {
    acquire, current, release, closeAll, nextScreenshotPath,
    /** Number of open or starting browsers; for tests and diagnostics. */
    size: () => sessions.size + launching.size,
  };
}

export type LocalBrowserSessions = ReturnType<typeof createLocalBrowserSessions>;
