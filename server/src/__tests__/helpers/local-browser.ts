import type {
  BrowserConsoleEntry, LaunchedLocalBrowser, LocalBrowserCookie, LocalBrowserLaunchInput, LocalBrowserLauncher, LocalBrowserPage,
  LocalBrowserStorageState,
} from "../../services/connectors/local-browser/launcher.js";
import type { SavedLocalBrowserSession, SavedSessionStore } from "../../services/connectors/local-browser/saved-session.js";

/** An in-memory browser that records what tools asked it to do. Test-only. */
export interface FakeBrowser extends LaunchedLocalBrowser {
  closed: boolean;
  actions: string[];
  /** What the session asked the launcher for. */
  input: LocalBrowserLaunchInput;
  /** The browser's live sign-ins; tests change them like a site would. */
  state: LocalBrowserStorageState;
  setCookie(cookie: Partial<LocalBrowserCookie> & Pick<LocalBrowserCookie, "name" | "value" | "domain">): void;
  emitConsole(entry: Omit<BrowserConsoleEntry, "at">): void;
  exitUnexpectedly(): void;
  /** A person closes the last tab: the browser saves what it needs, then exits. */
  closeLastTab(): Promise<void>;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function fakeLauncher(options: {
  pid?: number | null; failWith?: Error; delayMs?: number;
  /** Sign-ins found in a Chrome profile folder from an earlier release; enables readProfileFolder. */
  profileFolderState?: LocalBrowserStorageState;
  beforeLaunch?: (input: LocalBrowserLaunchInput) => Promise<void> | void;
  beforeNavigate?: (url: string, input: LocalBrowserLaunchInput) => Promise<void> | void;
  beforeClose?: (input: LocalBrowserLaunchInput) => Promise<void> | void;
} = {}) {
  const launched: FakeBrowser[] = [];
  const foldersRead: string[] = [];
  const launcher: LocalBrowserLauncher = {
    async launch(input) {
      if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs));
      if (options.failWith) throw options.failWith;
      await options.beforeLaunch?.(input);
      let currentUrl = "about:blank";
      let consoleListener: ((entry: BrowserConsoleEntry) => void) | null = null;
      let navigationListener: (() => void) | null = null;
      let exitListener: (() => void) | null = null;
      let lastTabListener: (() => Promise<void>) | null = null;
      const actions: string[] = [];
      const page: LocalBrowserPage = {
        async navigate(url) { await options.beforeNavigate?.(url, input); actions.push(`navigate ${url}`); currentUrl = url; navigationListener?.(); },
        url: () => currentUrl,
        title: async () => `Title of ${currentUrl}`,
        accessibilitySnapshot: async () => `- heading "Page at ${currentUrl}"\n- button "Sign in"`,
        async click(selector) { actions.push(`click ${selector}`); if (selector === "missing") throw Object.assign(new Error("locator.click: Timeout 1000ms exceeded.\nCall log: ..."), { name: "TimeoutError" }); },
        async fill(selector, text) { actions.push(`fill ${selector}=${text}`); },
        async pressEnter(selector) { actions.push(`enter ${selector}`); },
        async screenshot({ path }) { actions.push(`screenshot ${path}`); },
      };
      const browser: FakeBrowser = {
        pid: options.pid === undefined ? 4242 + launched.length : options.pid,
        page, actions, closed: false, input,
        state: clone(input.storageState ?? { cookies: [], origins: [] }),
        setCookie(cookie) {
          const full: LocalBrowserCookie = { path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax", ...cookie };
          browser.state.cookies = browser.state.cookies
            .filter(existing => !(existing.name === full.name && existing.domain === full.domain && existing.path === full.path))
            .concat(full);
        },
        onConsole(listener) { consoleListener = listener; },
        onNavigated(listener) { navigationListener = listener; },
        onLastTabClosing(listener) { lastTabListener = listener; },
        onExit(listener) { exitListener = listener; },
        async storageState() {
          if (browser.closed) throw new Error("Target page, context or browser has been closed");
          return clone(browser.state);
        },
        async close() { await options.beforeClose?.(input); browser.closed = true; exitListener?.(); },
        emitConsole(entry) { consoleListener?.({ at: new Date().toISOString(), ...entry }); },
        exitUnexpectedly() { browser.closed = true; exitListener?.(); },
        async closeLastTab() { await lastTabListener?.(); browser.closed = true; exitListener?.(); },
      };
      launched.push(browser);
      return browser;
    },
    ...(options.profileFolderState ? {
      async readProfileFolder(userDataDir: string) { foldersRead.push(userDataDir); return clone(options.profileFolderState!); },
    } : {}),
  };
  return { launcher, launched, foldersRead };
}

/** Saved sign-ins kept in memory instead of an encrypted file. Test-only. */
export function fakeSavedSessionStore(initial: Record<string, SavedLocalBrowserSession> = {}) {
  const saved = new Map(Object.entries(initial).map(([key, value]) => [key, clone(value)]));
  let queue: Promise<unknown> = Promise.resolve();
  const store: SavedSessionStore = {
    read: async (profile) => (saved.has(profile.key) ? clone(saved.get(profile.key)!) : null),
    update(profile, change) {
      const next = queue.catch(() => undefined).then(async () => {
        const updated = await change(saved.has(profile.key) ? clone(saved.get(profile.key)!) : null);
        saved.set(profile.key, clone(updated));
        return updated;
      });
      queue = next;
      return next;
    },
  };
  return { store, saved };
}

/** A process registry that records calls instead of writing files. Test-only. */
export function fakeProcessRecord() {
  const records = new Map<string, { runId: string; companyId: string; pid: number }>();
  let next = 0;
  return {
    records,
    record: async (input: { runId: string; companyId: string; pid: number }) => {
      const key = `record-${++next}`;
      records.set(key, input);
      return key;
    },
    forget: async (key: string) => { records.delete(key); },
  };
}
