import fs from "node:fs/promises";
import path from "node:path";
import type { LiveEvent } from "@corpforge/shared";
import { resolveCorpforgeInstanceRoot } from "../../../home-paths.js";
import { subscribeAllCompanyLiveEvents } from "../../live-events.js";
import { createWorkScheduler } from "../../work-scheduler.js";
import type { BrowserConsoleEntry, LaunchedLocalBrowser, LocalBrowserLauncher } from "./launcher.js";
import { localBrowserProcessRecord, type LocalBrowserProcessRecord } from "./orphans.js";

/** Run statuses after which a run will never call a tool again. */
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "interrupted", "failed", "cancelled", "timed_out"]);
const MAX_CONSOLE_ENTRIES = 200;
/** A window opened for a person closes itself after this long. */
export const PERSON_WINDOW_LIFETIME_MS = 30 * 60_000;

export interface LocalBrowserOwner {
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string | null;
}

/** A saved Chrome profile: sign-ins and cookies survive between runs. */
export interface LocalBrowserProfile {
  /** Stable identity of the profile, the connection id. */
  key: string;
  companyId: string;
  userDataDir: string;
}

export type LocalBrowserHolder =
  | { kind: "run"; owner: LocalBrowserOwner }
  | { kind: "person"; companyId: string; userId: string; closesAt: number }
  /** A run's window the agent handed to a person; it outlives the run. */
  | { kind: "handover"; owner: LocalBrowserOwner; message: string; closesAt: number };

/** Why a handed-over window closed, reported once to wake the agent. */
export interface LocalBrowserHandoverClosed {
  owner: LocalBrowserOwner;
  message: string;
  url: string;
  reason: "closed" | "timed_out";
}

export interface LocalBrowserSession {
  /**
   * Run id for a run's browser, `handover:<runId>` once handed to a person,
   * `person:<profile>` for a sign-in window.
   */
  key: string;
  holder: LocalBrowserHolder;
  profileKey: string | null;
  /** False when Chrome runs hidden, so no person could use the window. */
  visible: boolean;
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
  scheduler?: Pick<ReturnType<typeof createWorkScheduler>, "schedule" | "cancel">;
  now?: () => number;
  /** Called once when a handed-over window closes, unless the server is shutting down. */
  onHandoverClosed?: (closed: LocalBrowserHandoverClosed) => void;
}

const personKey = (profileKey: string) => `person:${profileKey}`;
const handoverKey = (runId: string) => `handover:${runId}`;
/** Session keys whose window belongs to a person rather than to a live run. */
const isPersonHeld = (key: string) => key.startsWith("person:") || key.startsWith("handover:");
/** Why a browser closed. Only "closed" and "timed_out" wake the agent of a handed-over window. */
type ReleaseReason = "closed" | "timed_out" | "shutdown" | "removed";

/**
 * Browsers kept in this server process: one per heartbeat run, and at most one
 * window per saved profile opened for a person.
 *
 * Lifecycle is event-driven. A run's browser starts on its first tool call and
 * stops when the agent closes it, when the run reaches a terminal status, or
 * when the browser exits. A person's window stops when they close it, when
 * they ask to, or at its single scheduled deadline. A saved profile has one
 * holder at a time, because Chrome cannot open the same profile twice. While
 * no browser is open nothing is subscribed and nothing is scheduled.
 */
export function createLocalBrowserSessions(deps: LocalBrowserSessionsDeps) {
  const sessions = new Map<string, LocalBrowserSession>();
  const launching = new Map<string, Promise<LocalBrowserSession>>();
  /** Saved profile key → session key holding it (open or starting). */
  const profileHolders = new Map<string, string>();
  const processRecord = deps.processRecord ?? localBrowserProcessRecord;
  const subscribe = deps.subscribe ?? subscribeAllCompanyLiveEvents;
  const screenshotRoot = deps.screenshotRoot ?? (() => path.join(resolveCorpforgeInstanceRoot(), "local-browser", "screenshots"));
  const headless = deps.headless ?? (() => process.env.CORPFORGE_LOCAL_BROWSER_HEADLESS === "true");
  const scheduler = deps.scheduler ?? createWorkScheduler();
  const now = deps.now ?? Date.now;
  const registryKeys = new Map<string, string>();
  let unsubscribe: (() => void) | null = null;

  function onLiveEvent(event: LiveEvent) {
    if (event.type !== "heartbeat.run.status") return;
    const runId = event.payload.runId;
    if (typeof runId !== "string" || !TERMINAL_RUN_STATUSES.has(String(event.payload.status))) return;
    if (sessions.has(runId) || launching.has(runId)) void release(runId).catch(() => undefined);
  }

  function updateSubscription() {
    // Only run browsers end with a run; a person's window has its own deadline.
    const active = [...sessions.keys(), ...launching.keys()].some(key => !isPersonHeld(key));
    if (active && !unsubscribe) unsubscribe = subscribe(onLiveEvent);
    if (!active && unsubscribe) { unsubscribe(); unsubscribe = null; }
  }

  function assertSameOwner(session: LocalBrowserSession, owner: LocalBrowserOwner) {
    const holder = session.holder;
    if (holder.kind !== "run" || holder.owner.companyId !== owner.companyId || holder.owner.agentId !== owner.agentId) {
      throw new LocalBrowserSessionError("This browser belongs to another run.", 404, "local_browser_session_not_found");
    }
  }

  function claimProfile(profile: LocalBrowserProfile | null, key: string) {
    if (!profile) return;
    const holder = profileHolders.get(profile.key);
    if (holder && holder !== key) {
      // Agents read this in a tool result; a person reads it in the Apps panel.
      const message = isPersonHeld(holder)
        ? "A person has the saved browser profile open. Continue other work and try again after they close the window."
        : key.startsWith("person:")
          ? "An agent run is using the saved browser profile. Open the sign-in window after the run finishes."
          : "Another run is using the saved browser profile. Continue other work and try again after it finishes.";
      throw new LocalBrowserSessionError(message, 409, "local_browser_profile_busy");
    }
    profileHolders.set(profile.key, key);
  }

  function releaseProfile(profileKey: string | null, key: string) {
    if (profileKey && profileHolders.get(profileKey) === key) profileHolders.delete(profileKey);
  }

  async function launch(key: string, holder: LocalBrowserHolder, profile: LocalBrowserProfile | null,
    timeoutMs: number, forceHeaded: boolean): Promise<LocalBrowserSession> {
    if (profile) await fs.mkdir(profile.userDataDir, { recursive: true });
    const hidden = forceHeaded ? false : headless();
    const browser = await deps.launcher.launch({
      headless: hidden, timeoutMs, ...(profile ? { userDataDir: profile.userDataDir } : {}),
    });
    const session: LocalBrowserSession = {
      key, holder, profileKey: profile?.key ?? null, visible: !hidden, browser, console: [], screenshotCount: 0,
      screenshotDirectory: path.join(screenshotRoot(), holder.kind === "run" ? holder.owner.runId : key.replace(":", "-")),
    };
    browser.onConsole((entry) => {
      session.console.push(entry);
      if (session.console.length > MAX_CONSOLE_ENTRIES) session.console.splice(0, session.console.length - MAX_CONSOLE_ENTRIES);
    });
    browser.onExit(() => {
      // The key changes when a run hands its window to a person.
      const current = session.key;
      if (sessions.get(current) !== session) return;
      sessions.delete(current);
      releaseProfile(session.profileKey, current);
      scheduler.cancel(current);
      void forgetProcess(current);
      updateSubscription();
      reportHandoverClosed(session, "closed");
    });
    if (browser.pid) {
      const companyId = holder.kind === "person" ? holder.companyId : holder.owner.companyId;
      const runId = holder.kind === "person" ? key : holder.owner.runId;
      try { registryKeys.set(key, await processRecord.record({ runId, companyId, pid: browser.pid })); }
      catch { /* The browser still works; only crash recovery loses this record. */ }
    }
    return session;
  }

  async function start(key: string, holder: LocalBrowserHolder, profile: LocalBrowserProfile | null,
    timeoutMs: number, forceHeaded: boolean): Promise<LocalBrowserSession> {
    claimProfile(profile, key);
    const started = launch(key, holder, profile, timeoutMs, forceHeaded);
    launching.set(key, started);
    updateSubscription();
    try {
      const session = await started;
      if (launching.get(key) !== started) {
        // The run ended, or the window was closed, while the browser was starting.
        await session.browser.close().catch(() => undefined);
        await forgetProcess(key);
        throw new LocalBrowserSessionError("The run ended before its browser started.", 409, "local_browser_run_ended");
      }
      sessions.set(key, session);
      return session;
    } catch (error) {
      releaseProfile(profile?.key ?? null, key);
      throw error;
    } finally {
      if (launching.get(key) === started) launching.delete(key);
      updateSubscription();
    }
  }

  async function forgetProcess(key: string) {
    const registryKey = registryKeys.get(key);
    if (!registryKey) return;
    registryKeys.delete(key);
    await processRecord.forget(registryKey).catch(() => undefined);
  }

  /**
   * Returns the run's browser, starting it on first use. With a saved profile
   * the browser uses that profile, and fails while another holder has it.
   */
  async function acquire(owner: LocalBrowserOwner, timeoutMs: number,
    options: { profile?: LocalBrowserProfile | null } = {}): Promise<LocalBrowserSession> {
    const existing = sessions.get(owner.runId);
    if (existing) { assertSameOwner(existing, owner); return existing; }
    const pending = launching.get(owner.runId);
    if (pending) { const session = await pending; assertSameOwner(session, owner); return session; }
    return start(owner.runId, { kind: "run", owner }, options.profile ?? null, timeoutMs, false);
  }

  /** Returns the run's open browser without starting one. */
  function current(owner: LocalBrowserOwner): LocalBrowserSession | null {
    const session = sessions.get(owner.runId) ?? null;
    if (session) assertSameOwner(session, owner);
    return session;
  }

  function reportHandoverClosed(session: LocalBrowserSession, reason: ReleaseReason, url = safeUrl(session)) {
    if (session.holder.kind !== "handover" || (reason !== "closed" && reason !== "timed_out") || !deps.onHandoverClosed) return;
    try {
      deps.onHandoverClosed({ owner: session.holder.owner, message: session.holder.message, url, reason });
    } catch { /* Reporting must never keep a window from closing. */ }
  }

  function safeUrl(session: LocalBrowserSession): string {
    try { return session.browser.page.url(); } catch { return ""; }
  }

  /**
   * Closes a browser by its session key. Closing an absent browser is not an
   * error. A handed-over window reports why it closed, except at shutdown.
   */
  async function release(key: string, reason: ReleaseReason = "closed"): Promise<boolean> {
    launching.delete(key);
    const session = sessions.get(key);
    sessions.delete(key);
    scheduler.cancel(key);
    if (session) releaseProfile(session.profileKey, key);
    else for (const [profileKey, holder] of profileHolders) if (holder === key) profileHolders.delete(profileKey);
    updateSubscription();
    if (!session) return false;
    const url = safeUrl(session);
    try { await session.browser.close(); }
    finally {
      await forgetProcess(key);
      reportHandoverClosed(session, reason, url);
    }
    return true;
  }

  /**
   * Hands the run's open, visible window to a person. It stays open after the
   * run ends, holds a saved profile like a sign-in window, and closes when the
   * person closes it or at its deadline; either reports once so the agent can
   * be woken. The run can start a new browser afterwards.
   */
  async function handOver(owner: LocalBrowserOwner, message: string): Promise<{ closesAt: number }> {
    const session = sessions.get(owner.runId);
    if (!session) throw new LocalBrowserSessionError("No browser is open for this run. Call browser_navigate first.", 409, "local_browser_not_open");
    assertSameOwner(session, owner);
    if (!session.visible) {
      throw new LocalBrowserSessionError(
        "This browser runs hidden on the computer that runs CorpForge, so a person cannot use it. Tell the person what you need in the task instead.",
        409, "local_browser_handover_hidden");
    }
    const key = handoverKey(owner.runId);
    const closesAt = now() + PERSON_WINDOW_LIFETIME_MS;
    sessions.delete(owner.runId);
    session.key = key;
    session.holder = { kind: "handover", owner, message, closesAt };
    sessions.set(key, session);
    if (session.profileKey) profileHolders.set(session.profileKey, key);
    const registryKey = registryKeys.get(owner.runId);
    if (registryKey) { registryKeys.delete(owner.runId); registryKeys.set(key, registryKey); }
    scheduler.schedule(key, closesAt, () => { void release(key, "timed_out").catch(() => undefined); });
    updateSubscription();
    return { closesAt };
  }

  /**
   * Opens a visible window on a saved profile so a person can sign in to the
   * sites agents will use. Opening it again returns the same window.
   */
  async function openForPerson(profile: LocalBrowserProfile, userId: string, timeoutMs: number) {
    const key = personKey(profile.key);
    const existing = sessions.get(key);
    if (existing) return existing;
    const pending = launching.get(key);
    if (pending) return pending;
    const closesAt = now() + PERSON_WINDOW_LIFETIME_MS;
    const session = await start(key, { kind: "person", companyId: profile.companyId, userId, closesAt }, profile, timeoutMs, true);
    scheduler.schedule(key, closesAt, () => { void release(key, "timed_out").catch(() => undefined); });
    return session;
  }

  function profileState(profileKey: string): { state: "closed" } | { state: "person"; closesAt: string } | { state: "run" } {
    const holder = profileHolders.get(profileKey);
    if (!holder) return { state: "closed" };
    if (!isPersonHeld(holder)) return { state: "run" };
    const session = sessions.get(holder);
    if (session && session.holder.kind !== "run") return { state: "person", closesAt: new Date(session.holder.closesAt).toISOString() };
    return { state: "person", closesAt: new Date(now() + PERSON_WINDOW_LIFETIME_MS).toISOString() };
  }

  /** Closes the person's window on a saved profile: a sign-in window or a handed-over one. */
  async function closeForPerson(profileKey: string): Promise<boolean> {
    const holder = profileHolders.get(profileKey);
    return release(holder && isPersonHeld(holder) ? holder : personKey(profileKey), "closed");
  }

  /**
   * Closes whatever holds a saved profile, a run or a person, because its
   * connection was removed. Nobody is woken: the connection is gone.
   */
  async function closeProfile(profileKey: string): Promise<boolean> {
    const holder = profileHolders.get(profileKey);
    return holder ? release(holder, "removed") : false;
  }

  async function nextScreenshotPath(session: LocalBrowserSession): Promise<string> {
    await fs.mkdir(session.screenshotDirectory, { recursive: true });
    session.screenshotCount += 1;
    return path.join(session.screenshotDirectory, `screenshot-${String(session.screenshotCount).padStart(3, "0")}.png`);
  }

  async function closeAll(): Promise<void> {
    await Promise.allSettled([...new Set([...sessions.keys(), ...launching.keys()])].map(key => release(key, "shutdown")));
  }

  return {
    acquire, current, release, closeAll, nextScreenshotPath, openForPerson, closeForPerson, closeProfile, profileState, handOver,
    /** Number of open or starting browsers; for tests and diagnostics. */
    size: () => sessions.size + launching.size,
  };
}

export type LocalBrowserSessions = ReturnType<typeof createLocalBrowserSessions>;
