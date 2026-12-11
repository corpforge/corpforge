import os from "node:os";
import type { Browser, BrowserContext, ConsoleMessage, Page } from "playwright-core";

/**
 * The only module that knows Playwright. Sessions and tools use these narrow
 * types, so another backend (for example a browser inside a remote sandbox)
 * can be added without touching them.
 */
export interface BrowserConsoleEntry {
  at: string;
  kind: "console" | "pageerror";
  level: string;
  text: string;
}

export interface LocalBrowserPage {
  navigate(url: string, timeoutMs: number): Promise<void>;
  url(): string;
  title(timeoutMs: number): Promise<string>;
  accessibilitySnapshot(timeoutMs: number): Promise<string>;
  click(selector: string, timeoutMs: number): Promise<void>;
  fill(selector: string, text: string, timeoutMs: number): Promise<void>;
  pressEnter(selector: string, timeoutMs: number): Promise<void>;
  screenshot(input: { path: string; fullPage: boolean; timeoutMs: number }): Promise<void>;
}

export interface LaunchedLocalBrowser {
  /** Operating-system process id of the browser, when known. */
  pid: number | null;
  page: LocalBrowserPage;
  /** Registers the single listener for console output and page errors. */
  onConsole(listener: (entry: BrowserConsoleEntry) => void): void;
  /** Called once if the browser exits or disconnects on its own. */
  onExit(listener: () => void): void;
  close(): Promise<void>;
}

export interface LocalBrowserLaunchInput {
  headless: boolean;
  timeoutMs: number;
  /** A saved profile folder. Absent: an in-memory profile discarded on close. */
  userDataDir?: string;
}

export interface LocalBrowserLauncher {
  launch(input: LocalBrowserLaunchInput): Promise<LaunchedLocalBrowser>;
}

export class LocalBrowserLaunchError extends Error {
  constructor(message: string, readonly code: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "LocalBrowserLaunchError";
  }
}

const MAX_CONSOLE_TEXT = 2_000;
const SETTLE_MS = 3_000;

/** Single-page apps keep rendering after "load". Give the page a short,
 * bounded chance to go quiet so the next snapshot shows the rendered view;
 * a page that never goes quiet is still usable, so this never fails. */
async function settle(page: Page, timeoutMs: number) {
  const budget = Math.min(SETTLE_MS, Math.max(0, timeoutMs));
  if (budget === 0) return;
  await page.waitForLoadState("networkidle", { timeout: budget }).catch(() => undefined);
}

function wrapPage(page: Page): LocalBrowserPage {
  return {
    async navigate(url, timeoutMs) {
      const startedAt = Date.now();
      await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
      await settle(page, timeoutMs - (Date.now() - startedAt));
    },
    url: () => page.url(),
    title: async (timeoutMs) => {
      const title = page.title();
      const timer = new Promise<string>(resolve => { setTimeout(() => resolve(""), timeoutMs).unref?.(); });
      return Promise.race([title, timer]);
    },
    accessibilitySnapshot: (timeoutMs) => page.locator("body").ariaSnapshot({ timeout: timeoutMs }),
    async click(selector, timeoutMs) {
      const startedAt = Date.now();
      await page.locator(selector).first().click({ timeout: timeoutMs });
      await settle(page, timeoutMs - (Date.now() - startedAt));
    },
    async fill(selector, text, timeoutMs) { await page.locator(selector).first().fill(text, { timeout: timeoutMs }); },
    async pressEnter(selector, timeoutMs) { await page.locator(selector).first().press("Enter", { timeout: timeoutMs }); },
    async screenshot({ path, fullPage, timeoutMs }) { await page.screenshot({ path, fullPage, timeout: timeoutMs, type: "png" }); },
  };
}

/**
 * Chrome on Windows derives its default profile folder from USERPROFILE. When
 * CorpForge runs with a different USERPROFILE (an isolated home, a service
 * account wrapper or a test harness), Chrome 136+ mistakes Playwright's
 * throwaway profile for the default one and refuses the debugging pipe
 * ("DevTools remote debugging requires a non-default data directory").
 * Launch it with the account's real profile folder instead.
 */
export function chromeEnvironment(
  environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  homedir: () => string = () => os.userInfo().homedir,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) if (typeof value === "string") result[key] = value;
  if (platform !== "win32") return result;
  let home: string;
  try { home = homedir(); } catch { return result; }
  if (home) { result.USERPROFILE = home; result.HOME = home; }
  return result;
}

/**
 * Asks Chrome for its own browser process id over the existing pipe, so no
 * debugging port is opened. Unknown when Chrome does not report it.
 */
async function browserProcessId(browser: Browser): Promise<number | null> {
  try {
    const session = await browser.newBrowserCDPSession();
    try {
      const info = await session.send("SystemInfo.getProcessInfo") as { processInfo?: Array<{ type?: string; id?: number }> };
      const id = info.processInfo?.find(entry => entry.type === "browser")?.id;
      return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
    } finally {
      await session.detach().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

function launchError(error: unknown): LocalBrowserLaunchError {
  const message = error instanceof Error ? error.message : String(error);
  if (/executable doesn't exist|chromium distribution 'chrome' is not found|not found at/i.test(message)) {
    return new LocalBrowserLaunchError(
      "Google Chrome is not installed on the computer that runs CorpForge. Install Chrome and try again.",
      "local_browser_chrome_missing", error);
  }
  if (/ProcessSingleton|profile (?:appears to be )?in use|user data directory is already in use/i.test(message)) {
    return new LocalBrowserLaunchError(
      "The saved browser profile is open in another Chrome window. Close that window and try again.",
      "local_browser_profile_in_use", error);
  }
  return new LocalBrowserLaunchError("CorpForge could not start Google Chrome on this computer.", "local_browser_launch_failed", error);
}

function wrapLaunched(page: Page, closeTarget: { close(): Promise<void> },
  onClosed: (listener: () => void) => void): Omit<LaunchedLocalBrowser, "pid"> {
  let consoleListener: ((entry: BrowserConsoleEntry) => void) | null = null;
  const emit = (entry: BrowserConsoleEntry) => consoleListener?.(entry);
  page.on("console", (message: ConsoleMessage) => emit({
    at: new Date().toISOString(), kind: "console", level: message.type(), text: message.text().slice(0, MAX_CONSOLE_TEXT),
  }));
  page.on("pageerror", (error: Error) => emit({
    at: new Date().toISOString(), kind: "pageerror", level: "error", text: String(error.stack ?? error.message).slice(0, MAX_CONSOLE_TEXT),
  }));
  return {
    page: wrapPage(page),
    onConsole(listener) { consoleListener = listener; },
    onExit: onClosed,
    async close() { await closeTarget.close(); },
  };
}

/**
 * Starts the Google Chrome installed on this computer. Without a profile
 * folder the context is in memory: no cookies or history survive `close()`.
 * With one, Chrome keeps sign-ins and cookies in that folder between runs.
 */
export function playwrightChromeLauncher(): LocalBrowserLauncher {
  return {
    async launch({ headless, timeoutMs, userDataDir }) {
      const { chromium } = await import("playwright-core");
      const viewport = { width: 1280, height: 800 };
      if (userDataDir) {
        let context: BrowserContext;
        try {
          context = await chromium.launchPersistentContext(userDataDir, {
            channel: "chrome", headless, timeout: timeoutMs, env: chromeEnvironment(), viewport,
          });
        } catch (error) {
          throw launchError(error);
        }
        const browser = context.browser();
        let page: Page;
        try {
          page = context.pages()[0] ?? await context.newPage();
        } catch {
          await context.close().catch(() => undefined);
          throw new LocalBrowserLaunchError("CorpForge could not open a page in Google Chrome.", "local_browser_launch_failed");
        }
        // Closing the last window ends a persistent context, so a person
        // closing it releases the profile too.
        const launched = wrapLaunched(page, context, listener => { context.once("close", () => listener()); });
        return { ...launched, pid: browser ? await browserProcessId(browser) : null };
      }
      let browser: Browser;
      try {
        browser = await chromium.launch({ channel: "chrome", headless, timeout: timeoutMs, env: chromeEnvironment() });
      } catch (error) {
        throw launchError(error);
      }
      let page: Page;
      try {
        const context = await browser.newContext({ viewport });
        page = await context.newPage();
      } catch {
        await browser.close().catch(() => undefined);
        throw new LocalBrowserLaunchError("CorpForge could not open a page in Google Chrome.", "local_browser_launch_failed");
      }
      const launched = wrapLaunched(page, browser, listener => { browser.once("disconnected", () => listener()); });
      return { ...launched, pid: await browserProcessId(browser) };
    },
  };
}
