import type { BrowserConsoleEntry, LaunchedLocalBrowser, LocalBrowserLaunchInput, LocalBrowserLauncher, LocalBrowserPage } from "../../services/connectors/local-browser/launcher.js";

/** An in-memory browser that records what tools asked it to do. Test-only. */
export interface FakeBrowser extends LaunchedLocalBrowser {
  closed: boolean;
  actions: string[];
  /** What the session asked the launcher for. */
  input: LocalBrowserLaunchInput;
  emitConsole(entry: Omit<BrowserConsoleEntry, "at">): void;
  exitUnexpectedly(): void;
}

export function fakeLauncher(options: { pid?: number | null; failWith?: Error; delayMs?: number } = {}) {
  const launched: FakeBrowser[] = [];
  const launcher: LocalBrowserLauncher = {
    async launch(input) {
      if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs));
      if (options.failWith) throw options.failWith;
      let currentUrl = "about:blank";
      let consoleListener: ((entry: BrowserConsoleEntry) => void) | null = null;
      let exitListener: (() => void) | null = null;
      const actions: string[] = [];
      const page: LocalBrowserPage = {
        async navigate(url) { actions.push(`navigate ${url}`); currentUrl = url; },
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
        onConsole(listener) { consoleListener = listener; },
        onExit(listener) { exitListener = listener; },
        async close() { browser.closed = true; },
        emitConsole(entry) { consoleListener?.({ at: new Date().toISOString(), ...entry }); },
        exitUnexpectedly() { browser.closed = true; exitListener?.(); },
      };
      launched.push(browser);
      return browser;
    },
  };
  return { launcher, launched };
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
