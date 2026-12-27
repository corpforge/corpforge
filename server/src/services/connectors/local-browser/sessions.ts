import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { LiveEvent } from "@corpforge/shared";
import { resolveCorpforgeInstanceRoot } from "../../../home-paths.js";
import { subscribeAllCompanyLiveEvents } from "../../live-events.js";
import { createWorkScheduler } from "../../work-scheduler.js";
import {
  LocalBrowserLaunchError, type BrowserConsoleEntry, type LaunchedLocalBrowser, type LocalBrowserLauncher, type LocalBrowserStorageState,
} from "./launcher.js";
import { localBrowserProcessRecord, type LocalBrowserProcessRecord } from "./orphans.js";
import {
  EMPTY_STORAGE_STATE, applyStateChanges, createSavedSessionStore, hasStateChanges, rotatingSitesIn, siteForHost, stateChanges,
  type SavedSessionStore,
} from "./saved-session.js";

/** Run statuses after which a run will never call a tool again. */
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "interrupted", "failed", "cancelled", "timed_out"]);
const MAX_CONSOLE_ENTRIES = 200;
/** A window opened for a person closes itself after this long. */
export const PERSON_WINDOW_LIFETIME_MS = 30 * 60_000;
/** Longest wait for a browser to report its sign-ins before it closes. */
const CAPTURE_TIMEOUT_MS = 5_000;
const HANDOVER_TIMEOUT_MS = 28_000;
const HANDOVER_AFTER_LAUNCH_MS = 5_000;
/** Lock name for the whole saved profile, used when runs share it one at a time. */
const WHOLE_PROFILE = "*";

export interface LocalBrowserOwner {
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string | null;
}

/**
 * A saved profile: sign-ins that survive between runs. CorpForge keeps them in
 * the profile's folder and starts every browser from them.
 */
export interface LocalBrowserProfile {
  /** Stable identity of the profile, the connection id. */
  key: string;
  companyId: string;
  /** Folder for this profile's saved sign-ins. */
  userDataDir: string;
  /** "parallel": every run starts its own browser; "one": one run or person at a time. */
  sharing: "parallel" | "one";
  /** Sites the connection owner made exclusive; CorpForge adds the ones it sees rotating sign-ins. */
  exclusiveSites: string[];
}

export type LocalBrowserHolder =
  | { kind: "run"; owner: LocalBrowserOwner }
  | { kind: "person"; companyId: string; userId: string; closesAt: number }
  /** A run's window the agent handed to a person; it outlives the run. */
  | { kind: "handover"; owner: LocalBrowserOwner; message: string; url: string; closesAt: number };

/** Why a handed-over window closed, reported once to wake the agent. */
export interface LocalBrowserHandoverClosed {
  owner: LocalBrowserOwner;
  message: string;
  url: string;
  reason: "closed" | "timed_out";
}

/** A run that found the saved profile or one of its sites busy, reported once when it is free. */
export interface LocalBrowserProfileFree {
  owner: LocalBrowserOwner;
  /** The exclusive site that is free, or null when the whole saved profile is. */
  site: string | null;
}

export interface LocalBrowserSession {
  /**
   * Run id for a run's browser, `handover:<runId>` once handed to a person,
   * `person:<profile>` for a sign-in window.
   */
  key: string;
  holder: LocalBrowserHolder;
  profileKey: string | null;
  profile: LocalBrowserProfile | null;
  /** False when Chrome runs hidden, so no person could use the window. */
  visible: boolean;
  browser: LaunchedLocalBrowser;
  console: BrowserConsoleEntry[];
  screenshotDirectory: string;
  screenshotCount: number;
  /** Sign-ins this browser started from, or last saved; its changes are measured from here. */
  baseState: LocalBrowserStorageState | null;
  /** Saves of this browser's sign-ins, one after another. */
  saving: Promise<void>;
  exited: boolean;
  registryKey: string | null;
}

export interface LocalBrowserHandedOver {
  closesAt: number;
  reopened: boolean;
  pageLoaded: boolean;
}

export class LocalBrowserSessionError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = "LocalBrowserSessionError";
  }
}

export interface LocalBrowserSessionsDeps {
  launcher: LocalBrowserLauncher;
  headless?: () => boolean | undefined;
  processRecord?: LocalBrowserProcessRecord;
  subscribe?: (listener: (event: LiveEvent) => void) => () => void;
  screenshotRoot?: () => string;
  scheduler?: Pick<ReturnType<typeof createWorkScheduler>, "schedule" | "cancel">;
  now?: () => number;
  /** Where saved profiles keep their sign-ins. */
  store?: SavedSessionStore;
  /** Called once when a handed-over window closes, unless the server is shutting down. */
  onHandoverClosed?: (closed: LocalBrowserHandoverClosed) => void;
  /** Called once for each run that waits for a busy saved profile or site, when it is free. */
  onProfileFree?: (free: LocalBrowserProfileFree) => void;
}

const personKey = (profileKey: string) => `person:${profileKey}`;
const handoverKey = (runId: string) => `handover:${runId}`;
/** Session keys whose window belongs to a person rather than to a live run. */
const isPersonHeld = (key: string) => key.startsWith("person:") || key.startsWith("handover:");
/** Why a browser closed. Only "closed" and "timed_out" wake the agent of a handed-over window. */
type ReleaseReason = "closed" | "timed_out" | "shutdown" | "removed";

const WAIT_OPTIONS = "Continue other work and try again later, or end your turn: CorpForge comments on the task and wakes you "
  + "when it is free. If you do not need to be signed in, use your web fetch tools instead.";

export const isWebUrl = (url: string) => /^https?:/i.test(url);

function configuredHeadless(): boolean | undefined {
  const value = process.env.CORPFORGE_LOCAL_BROWSER_HEADLESS;
  return value === "true" ? true : value === "false" ? false : undefined;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out")), timeoutMs);
    timer.unref?.();
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/**
 * Browsers kept in this server process: one per heartbeat run, at most one
 * sign-in window per saved profile, and windows agents handed to a person.
 *
 * Lifecycle is event-driven. A run's browser starts on its first tool call and
 * stops when the agent closes it, when the run reaches a terminal status, or
 * when the browser exits. A person's window stops when they close it, when
 * they ask to, or at its single scheduled deadline. While no browser is open
 * nothing is subscribed and nothing is scheduled.
 *
 * Saved profiles: every browser starts from the profile's saved sign-ins and
 * writes back only what it changed, when it closes and, for a person's
 * window, after each page load. Runs use a saved profile in parallel, except
 * on exclusive sites, which one browser uses at a time; with sharing "one"
 * the whole profile has one holder. A run that finds either busy is told how
 * to wait and reported once when it is free.
 */
export function createLocalBrowserSessions(deps: LocalBrowserSessionsDeps) {
  const sessions = new Map<string, LocalBrowserSession>();
  const launching = new Map<string, Promise<LocalBrowserSession>>();
  /** Session key → saved profile key, for open and starting browsers. */
  const sessionProfiles = new Map<string, string>();
  /** Saved profile key → lock (an exclusive site, or the whole profile) → session key holding it. */
  const locks = new Map<string, Map<string, string>>();
  /** Saved profile key → lock → waiting runs, one per agent and task. */
  const waiters = new Map<string, Map<string, Map<string, LocalBrowserOwner>>>();
  /** Saved profile key → sites seen rotating their sign-in, from its saved session. */
  const rotatingSites = new Map<string, string[]>();
  const processRecord = deps.processRecord ?? localBrowserProcessRecord;
  const subscribe = deps.subscribe ?? subscribeAllCompanyLiveEvents;
  const screenshotRoot = deps.screenshotRoot ?? (() => path.join(resolveCorpforgeInstanceRoot(), "local-browser", "screenshots"));
  const headless = deps.headless ?? configuredHeadless;
  const scheduler = deps.scheduler ?? createWorkScheduler();
  const now = deps.now ?? Date.now;
  const store = deps.store ?? createSavedSessionStore();
  const handingOver = new Map<string, Promise<void>>();
  const closing = new Set<Promise<void>>();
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

  function assertNotHandingOver(runId: string) {
    if (!handingOver.has(runId)) return;
    throw new LocalBrowserSessionError(
      "This browser is being handed to a person. Wait for the result of browser_hand_over.", 409, "local_browser_handing_over");
  }

  function assertSameOwner(session: LocalBrowserSession, owner: LocalBrowserOwner) {
    const holder = session.holder;
    if (holder.kind !== "run" || holder.owner.companyId !== owner.companyId || holder.owner.agentId !== owner.agentId) {
      throw new LocalBrowserSessionError("This browser belongs to another run.", 404, "local_browser_session_not_found");
    }
  }

  // ---- Locks on exclusive sites and on the whole saved profile -------------

  function busyError(lock: string, holder: string, requester: string): LocalBrowserSessionError {
    if (lock !== WHOLE_PROFILE) {
      return new LocalBrowserSessionError(
        `Another browser is using ${lock}, which only one browser may use at a time with this saved profile. ${WAIT_OPTIONS}`,
        409, "local_browser_site_busy");
    }
    // Agents read this in a tool result; a person reads it in the Apps panel.
    const message = isPersonHeld(holder)
      ? `A person has the saved browser profile open. ${WAIT_OPTIONS}`
      : requester.startsWith("person:")
        ? "An agent run is using the saved browser profile. Open the sign-in window after the run finishes."
        : `Another run is using the saved browser profile, which this connection lets one run use at a time. ${WAIT_OPTIONS}`;
    return new LocalBrowserSessionError(message, 409, "local_browser_profile_busy");
  }

  /** Takes a lock for a browser, or records the waiting run and throws. */
  function claimLock(profile: LocalBrowserProfile, lock: string, key: string, waiter: LocalBrowserOwner | null) {
    const held = locks.get(profile.key) ?? new Map<string, string>();
    const holder = held.get(lock);
    if (holder && holder !== key) {
      if (waiter?.issueId) {
        const byLock = waiters.get(profile.key) ?? new Map<string, Map<string, LocalBrowserOwner>>();
        const queue = byLock.get(lock) ?? new Map<string, LocalBrowserOwner>();
        queue.set(`${waiter.agentId}:${waiter.issueId}`, waiter);
        byLock.set(lock, queue);
        waiters.set(profile.key, byLock);
      }
      throw busyError(lock, holder, key);
    }
    held.set(lock, key);
    locks.set(profile.key, held);
  }

  /** Frees every lock a browser holds and reports each waiting run once. */
  function releaseLocks(key: string) {
    const freed: Array<[string, string]> = [];
    for (const [profileKey, held] of locks) {
      for (const [lock, holder] of held) if (holder === key) { held.delete(lock); freed.push([profileKey, lock]); }
      if (!held.size) locks.delete(profileKey);
    }
    for (const [profileKey, lock] of freed) {
      const byLock = waiters.get(profileKey);
      const queue = byLock?.get(lock);
      if (!byLock || !queue) continue;
      byLock.delete(lock);
      if (!byLock.size) waiters.delete(profileKey);
      for (const owner of queue.values()) {
        try { deps.onProfileFree?.({ owner, site: lock === WHOLE_PROFILE ? null : lock }); }
        catch { /* Reporting must never keep a lock held. */ }
      }
    }
  }

  function moveLocks(from: string, to: string) {
    for (const held of locks.values()) for (const [lock, holder] of held) if (holder === from) held.set(lock, to);
  }

  function exclusiveSitesOf(profile: LocalBrowserProfile): string[] {
    return [...new Set([...profile.exclusiveSites, ...(rotatingSites.get(profile.key) ?? [])])];
  }

  // ---- Saved sign-ins -------------------------------------------------------

  /** Moves the sign-ins of a Chrome profile folder that an earlier release kept into the saved session. */
  async function importProfileFolder(profile: LocalBrowserProfile, timeoutMs: number): Promise<LocalBrowserStorageState> {
    if (!deps.launcher.readProfileFolder || !existsSync(path.join(profile.userDataDir, "Default"))) return EMPTY_STORAGE_STATE;
    return deps.launcher.readProfileFolder(profile.userDataDir, timeoutMs);
  }

  async function loadSaved(profile: LocalBrowserProfile, timeoutMs: number): Promise<LocalBrowserStorageState> {
    const saved = await store.read(profile)
      ?? await store.update(profile, async current => current ?? { state: await importProfileFolder(profile, timeoutMs), rotatingSites: [] });
    rotatingSites.set(profile.key, saved.rotatingSites);
    return saved.state;
  }

  /**
   * Writes what a browser changed in its sign-ins since it started or last
   * saved. A run's browser also reports sites whose sign-in rotated, which
   * become exclusive; a person signing in again is not a rotation.
   */
  function saveChanges(session: LocalBrowserSession, captured?: LocalBrowserStorageState): Promise<void> {
    const profile = session.profile;
    if (!profile || !session.baseState) return session.saving;
    session.saving = session.saving.then(async () => {
      const base = session.baseState;
      if (!base) return;
      const current = captured ?? await withTimeout(session.browser.storageState(), CAPTURE_TIMEOUT_MS);
      const changes = stateChanges(base, current);
      const rotated = session.holder.kind === "run" ? rotatingSitesIn(base, current) : [];
      session.baseState = current;
      if (!hasStateChanges(changes) && rotated.length === 0) return;
      const saved = await store.update(profile, existing => {
        const previous = existing ?? { state: EMPTY_STORAGE_STATE, rotatingSites: [] };
        return {
          state: applyStateChanges(previous.state, changes),
          rotatingSites: [...new Set([...previous.rotatingSites, ...rotated])],
        };
      });
      rotatingSites.set(profile.key, saved.rotatingSites);
    }).catch(() => undefined);
    return session.saving;
  }

  // ---- Browsers -------------------------------------------------------------

  async function launch(key: string, holder: LocalBrowserHolder, profile: LocalBrowserProfile | null,
    timeoutMs: number, forceHeaded: boolean): Promise<LocalBrowserSession> {
    const saved = profile ? await loadSaved(profile, timeoutMs) : null;
    return openBrowser(key, holder, profile, saved, forceHeaded ? false : headless() !== false, timeoutMs);
  }

  async function openBrowser(key: string, holder: LocalBrowserHolder, profile: LocalBrowserProfile | null,
    storageState: LocalBrowserStorageState | null, hidden: boolean, timeoutMs: number): Promise<LocalBrowserSession> {
    const browser = await deps.launcher.launch({ headless: hidden, timeoutMs, ...(storageState ? { storageState } : {}) });
    const session: LocalBrowserSession = {
      key, holder, profileKey: profile?.key ?? null, profile, visible: !hidden, browser, console: [], screenshotCount: 0,
      screenshotDirectory: path.join(screenshotRoot(), holder.kind === "run" ? holder.owner.runId : key.replace(":", "-")),
      baseState: profile ? storageState : null, saving: Promise.resolve(), exited: false, registryKey: null,
    };
    browser.onConsole((entry) => {
      session.console.push(entry);
      if (session.console.length > MAX_CONSOLE_ENTRIES) session.console.splice(0, session.console.length - MAX_CONSOLE_ENTRIES);
    });
    // Every page load is saved, for runs too: a server that dies before the
    // browser closes must not lose a sign-in the site has already rotated.
    browser.onNavigated(() => { if (sessions.get(session.key) === session && !handingOver.has(session.key)) void saveChanges(session); });
    browser.onLastTabClosing(async () => { if (sessions.get(session.key) === session) await saveChanges(session); });
    browser.onExit(() => {
      session.exited = true;
      // The key changes when a run hands its window to a person.
      const current = session.key;
      if (sessions.get(current) !== session) return;
      sessions.delete(current);
      sessionProfiles.delete(current);
      releaseLocks(current);
      scheduler.cancel(current);
      void forgetProcess(session);
      updateSubscription();
      reportHandoverClosed(session, "closed");
    });
    if (browser.pid) {
      const companyId = holder.kind === "person" ? holder.companyId : holder.owner.companyId;
      const runId = holder.kind === "person" ? key : holder.owner.runId;
      try { session.registryKey = await processRecord.record({ runId, companyId, pid: browser.pid }); }
      catch { /* The browser still works; only crash recovery loses this record. */ }
    }
    return session;
  }

  async function start(key: string, holder: LocalBrowserHolder, profile: LocalBrowserProfile | null,
    timeoutMs: number, forceHeaded: boolean): Promise<LocalBrowserSession> {
    if (profile?.sharing === "one") claimLock(profile, WHOLE_PROFILE, key, holder.kind === "run" ? holder.owner : null);
    if (profile) sessionProfiles.set(key, profile.key);
    const started = launch(key, holder, profile, timeoutMs, forceHeaded);
    launching.set(key, started);
    updateSubscription();
    try {
      const session = await started;
      if (launching.get(key) !== started) {
        // The run ended, or the window was closed, while the browser was starting.
        await discard(session);
        throw new LocalBrowserSessionError("The run ended before its browser started.", 409, "local_browser_run_ended");
      }
      sessions.set(key, session);
      return session;
    } catch (error) {
      if (!sessions.has(key)) { sessionProfiles.delete(key); releaseLocks(key); }
      throw error;
    } finally {
      if (launching.get(key) === started) launching.delete(key);
      updateSubscription();
    }
  }

  async function forgetProcess(session: LocalBrowserSession) {
    const registryKey = session.registryKey;
    if (!registryKey) return;
    session.registryKey = null;
    await processRecord.forget(registryKey).catch(() => undefined);
  }

  async function discard(session: LocalBrowserSession) {
    await session.browser.close().catch(() => undefined);
    await forgetProcess(session);
  }

  function trackClosing(work: Promise<void>): Promise<void> {
    const tracked = work.catch(() => undefined).finally(() => { closing.delete(tracked); });
    closing.add(tracked);
    return tracked;
  }

  /**
   * Returns the run's browser, starting it on first use. With a saved profile
   * the browser starts signed in, from the profile's saved sign-ins.
   */
  async function acquire(owner: LocalBrowserOwner, timeoutMs: number,
    options: { profile?: LocalBrowserProfile | null } = {}): Promise<LocalBrowserSession> {
    assertNotHandingOver(owner.runId);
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
    assertNotHandingOver(owner.runId);
    return session;
  }

  /**
   * Before a run's browser uses a page, takes the lock of the exclusive site
   * the page belongs to. Throws, and records the run as waiting, when another
   * browser holds it. Pages on other sites need no lock.
   */
  function claimSite(owner: LocalBrowserOwner, url: string) {
    const session = current(owner);
    const profile = session?.profile;
    if (!session || !profile || profile.sharing === "one") return;
    let host: string;
    try { host = new URL(url).hostname; } catch { return; }
    const site = siteForHost(host, exclusiveSitesOf(profile));
    if (site) claimLock(profile, site, session.key, owner);
  }

  function reportHandoverClosed(session: LocalBrowserSession, reason: ReleaseReason, url = reportedUrl(session)) {
    if (session.holder.kind !== "handover" || (reason !== "closed" && reason !== "timed_out") || !deps.onHandoverClosed) return;
    try {
      deps.onHandoverClosed({ owner: session.holder.owner, message: session.holder.message, url, reason });
    } catch { /* Reporting must never keep a window from closing. */ }
  }

  function safeUrl(session: LocalBrowserSession): string {
    try { return session.browser.page.url(); } catch { return ""; }
  }

  function reportedUrl(session: LocalBrowserSession): string {
    const url = safeUrl(session);
    return session.holder.kind === "handover" && !isWebUrl(url) ? session.holder.url : url;
  }

  /**
   * Closes a browser by its session key, after saving what it changed in a
   * saved profile's sign-ins. Closing an absent browser is not an error. A
   * handed-over window reports why it closed, except at shutdown.
   */
  async function release(key: string, reason: ReleaseReason = "closed"): Promise<boolean> {
    launching.delete(key);
    const session = sessions.get(key);
    const handover = handingOver.get(key);
    sessions.delete(key);
    scheduler.cancel(key);
    updateSubscription();
    if (!session) { sessionProfiles.delete(key); releaseLocks(key); return false; }
    const url = reportedUrl(session);
    // A removed connection's sign-ins are being deleted, so nothing is saved.
    if (reason !== "removed") await saveChanges(session);
    try { await session.browser.close(); }
    finally {
      sessionProfiles.delete(key);
      releaseLocks(key);
      await forgetProcess(session);
      reportHandoverClosed(session, reason, url);
      await handover;
    }
    return true;
  }

  function runEndedDuringHandOver() {
    return new LocalBrowserSessionError("The run's browser closed before its window was handed over.", 409, "local_browser_run_ended");
  }

  function deliver(session: LocalBrowserSession, owner: LocalBrowserOwner, message: string, url: string): number {
    const closesAt = now() + PERSON_WINDOW_LIFETIME_MS;
    let key = handoverKey(owner.runId);
    for (let count = 2; sessions.has(key); count += 1) key = `${handoverKey(owner.runId)}:${count}`;
    sessions.delete(owner.runId);
    session.key = key;
    session.holder = { kind: "handover", owner, message, url, closesAt };
    sessions.set(key, session);
    const profileKey = sessionProfiles.get(owner.runId);
    if (profileKey) { sessionProfiles.delete(owner.runId); sessionProfiles.set(key, profileKey); }
    moveLocks(owner.runId, key);
    scheduler.schedule(key, closesAt, () => { void release(key, "timed_out").catch(() => undefined); });
    updateSubscription();
    return closesAt;
  }

  async function openHandoverWindow(session: LocalBrowserSession, owner: LocalBrowserOwner, message: string, url: string,
    left: () => number): Promise<LocalBrowserSession> {
    const assertHeld = () => { if (sessions.get(owner.runId) !== session) throw runEndedDuringHandOver(); };
    const state = await withTimeout(
      session.saving.then(() => session.browser.storageState()), Math.min(CAPTURE_TIMEOUT_MS, left()));
    assertHeld();
    await saveChanges(session, state);
    assertHeld();
    const launchMs = Math.max(left() / 2, left() - HANDOVER_AFTER_LAUNCH_MS);
    const holder: LocalBrowserHolder = { kind: "handover", owner, message, url, closesAt: now() + PERSON_WINDOW_LIFETIME_MS };
    const opening = openBrowser(handoverKey(owner.runId), holder, session.profile, state, false, launchMs);
    try {
      return await withTimeout(opening, launchMs);
    } catch (error) {
      void trackClosing(opening.then(discard));
      throw error;
    }
  }

  async function handOver(owner: LocalBrowserOwner, message: string, timeoutMs = HANDOVER_TIMEOUT_MS): Promise<LocalBrowserHandedOver> {
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(1, deadline - Date.now());
    const session = current(owner);
    if (!session) throw new LocalBrowserSessionError("No browser is open for this run. Call browser_navigate first.", 409, "local_browser_not_open");
    if (!session.visible && headless() === true) {
      throw new LocalBrowserSessionError(
        "This browser runs hidden on the computer that runs CorpForge, so a person cannot use it. Tell the person what you need in the task instead.",
        409, "local_browser_handover_hidden");
    }
    const url = safeUrl(session);
    if (session.visible) {
      await saveChanges(session);
      if (sessions.get(owner.runId) !== session) throw runEndedDuringHandOver();
      return { closesAt: deliver(session, owner, message, url), reopened: false, pageLoaded: true };
    }

    let settle!: () => void;
    handingOver.set(owner.runId, new Promise<void>(resolve => { settle = resolve; }));
    let window: LocalBrowserSession;
    let closesAt: number;
    try {
      window = await openHandoverWindow(session, owner, message, url, left);
      if (window.exited || sessions.get(owner.runId) !== session) {
        await discard(window);
        throw new Error("The window closed before it was handed over.");
      }
      closesAt = deliver(window, owner, message, url);
    } catch (error) {
      if (sessions.get(owner.runId) !== session) throw runEndedDuringHandOver();
      const cause = error instanceof LocalBrowserLaunchError ? ` ${error.message}` : "";
      throw new LocalBrowserSessionError(
        `The window for the person could not be opened.${cause} Your hidden browser is still open on the same page with its `
          + "sign-ins. Continue with it, try browser_hand_over again, or tell the person in the task what you need.",
        503, "local_browser_handover_failed");
    } finally {
      handingOver.delete(owner.runId);
      settle();
      if (sessions.get(owner.runId) === session) void saveChanges(session);
    }

    const hiddenClosed = trackClosing(session.browser.close().then(() => forgetProcess(session)));
    await withTimeout(hiddenClosed, left() / 2).catch(() => undefined);
    let pageLoaded = false;
    if (isWebUrl(url)) {
      const loadMs = left();
      pageLoaded = await withTimeout(window.browser.page.navigate(url, loadMs), loadMs).then(() => true, () => false);
    }
    return { closesAt, reopened: true, pageLoaded };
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

  const keysOfProfile = (profileKey: string) =>
    [...sessionProfiles].filter(([, value]) => value === profileKey).map(([key]) => key);

  /**
   * The person's window on a saved profile, if one is open, else whether a run
   * holds the whole profile (sharing "one"). Runs that share it in parallel
   * leave it free for a person.
   */
  function profileState(profileKey: string): { state: "closed" } | { state: "person"; closesAt: string } | { state: "run" } {
    const personHeld = keysOfProfile(profileKey).filter(isPersonHeld)
      .map(key => sessions.get(key)?.holder).filter(holder => holder && holder.kind !== "run");
    if (personHeld.length) {
      const closesAt = Math.min(...personHeld.map(holder => (holder as { closesAt: number }).closesAt));
      return { state: "person", closesAt: new Date(closesAt).toISOString() };
    }
    const holder = locks.get(profileKey)?.get(WHOLE_PROFILE);
    if (holder && isPersonHeld(holder)) return { state: "person", closesAt: new Date(now() + PERSON_WINDOW_LIFETIME_MS).toISOString() };
    return holder ? { state: "run" } : { state: "closed" };
  }

  /** Closes every person's window on a saved profile: the sign-in window and handed-over ones. */
  async function closeForPerson(profileKey: string): Promise<boolean> {
    const keys = keysOfProfile(profileKey).filter(isPersonHeld);
    if (!keys.includes(personKey(profileKey))) keys.push(personKey(profileKey));
    const closed = await Promise.all(keys.map(key => release(key, "closed")));
    return closed.some(Boolean);
  }

  /**
   * Closes every browser on a saved profile, runs and people, because its
   * connection was removed. Nobody is woken: the connection is gone.
   */
  async function closeProfile(profileKey: string): Promise<boolean> {
    waiters.delete(profileKey);
    const closed = await Promise.all(keysOfProfile(profileKey).map(key => release(key, "removed")));
    locks.delete(profileKey);
    rotatingSites.delete(profileKey);
    return closed.some(Boolean);
  }

  /** Sites of a saved profile that one browser uses at a time: listed by the owner, and seen rotating. */
  async function exclusiveSites(profile: LocalBrowserProfile): Promise<{ listed: string[]; detected: string[] }> {
    const saved = await store.read(profile).catch(() => null);
    if (saved) rotatingSites.set(profile.key, saved.rotatingSites);
    const detected = (saved?.rotatingSites ?? rotatingSites.get(profile.key) ?? []).filter(site => !profile.exclusiveSites.includes(site));
    return { listed: profile.exclusiveSites, detected };
  }

  async function nextScreenshotPath(session: LocalBrowserSession): Promise<string> {
    await fs.mkdir(session.screenshotDirectory, { recursive: true });
    session.screenshotCount += 1;
    return path.join(session.screenshotDirectory, `screenshot-${String(session.screenshotCount).padStart(3, "0")}.png`);
  }

  async function closeAll(): Promise<void> {
    await Promise.allSettled([...new Set([...sessions.keys(), ...launching.keys()])].map(key => release(key, "shutdown")));
    await Promise.all(closing);
  }

  return {
    acquire, current, claimSite, release, closeAll, nextScreenshotPath, openForPerson, closeForPerson, closeProfile, profileState,
    handOver, exclusiveSites,
    /** Number of open or starting browsers; for tests and diagnostics. */
    size: () => sessions.size + launching.size,
  };
}

export type LocalBrowserSessions = ReturnType<typeof createLocalBrowserSessions>;
