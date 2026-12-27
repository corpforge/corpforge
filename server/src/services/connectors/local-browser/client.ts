import fs from "node:fs/promises";
import type { DeploymentExposure, LocalBrowserWindowState } from "@corpforge/shared";
import { loadConfig } from "../../../config.js";
import { HttpError } from "../../../errors.js";
import { nativeRestFailure as failure } from "../../native-rest-client.js";
import { isLocalBrowserConnection, isLocalBrowserToolName, parseLocalBrowserArguments } from "./catalog.js";
import { LocalBrowserLaunchError, playwrightChromeLauncher } from "./launcher.js";
import { localBrowserProfileDirectory, localBrowserProfileFor } from "./profiles.js";
import { LocalBrowserSavedSessionError } from "./saved-session.js";
import {
  LocalBrowserSessionError, createLocalBrowserSessions, isWebUrl, type LocalBrowserHandoverClosed, type LocalBrowserOwner, type LocalBrowserProfileFree,
  type LocalBrowserSession, type LocalBrowserSessions,
} from "./sessions.js";

const MAX_SNAPSHOT_CHARS = 60_000;
/** Time kept back from the gateway's deadline so a reply can still be sent. */
const DEADLINE_MARGIN_MS = 1_500;

let cachedExposure: DeploymentExposure | null = null;
/** Callers that do not pass the exposure fall back to the server's own configuration, so the check fails closed. */
function configuredDeploymentExposure(): DeploymentExposure {
  cachedExposure ??= loadConfig().deploymentExposure;
  return cachedExposure;
}

let defaultSessions: LocalBrowserSessions | null = null;
let handoverListener: ((closed: LocalBrowserHandoverClosed) => void) | null = null;
let profileFreeListener: ((free: LocalBrowserProfileFree) => void) | null = null;
export function localBrowserSessions(): LocalBrowserSessions {
  defaultSessions ??= createLocalBrowserSessions({
    launcher: playwrightChromeLauncher(),
    onHandoverClosed: (closed) => handoverListener?.(closed),
    onProfileFree: (free) => profileFreeListener?.(free),
  });
  return defaultSessions;
}

/** Registers what happens when a busy saved profile or site is free for a waiting run; set once at server start. */
export function onLocalBrowserProfileFree(listener: ((free: LocalBrowserProfileFree) => void) | null): void {
  profileFreeListener = listener;
}

/** Registers what happens when a handed-over window closes; set once at server start. */
export function onLocalBrowserHandoverClosed(listener: ((closed: LocalBrowserHandoverClosed) => void) | null): void {
  handoverListener = listener;
}

/** Closes every open browser; called when the server shuts down. */
export async function closeLocalBrowsers(): Promise<void> {
  await defaultSessions?.closeAll();
}

type Binding = { companyId: string; agentId: string | null; runId?: string | null; issueId?: string | null };

export interface LocalBrowserToolInput {
  binding: Binding;
  /** The gateway passes the whole connection row; only these fields are read. */
  connection: { companyId: string; id?: string | null; config?: Record<string, unknown> | null };
  toolName: string;
  parameters: unknown;
  deadlineAt?: number;
  deploymentExposure?: DeploymentExposure;
}

function firstLine(message: string) {
  return message.split("\n").map(line => line.trim()).find(Boolean)?.slice(0, 500) ?? "The browser action failed.";
}

function actionFailure(error: unknown): Error {
  if (error instanceof HttpError) return error;
  if (error instanceof LocalBrowserSessionError) return failure(error.status, error.code, error.message);
  if (error instanceof LocalBrowserLaunchError) return failure(503, error.code, error.message);
  if (error instanceof LocalBrowserSavedSessionError) return failure(409, error.code, error.message);
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === "TimeoutError") {
    return failure(504, "local_browser_timeout", `The browser action timed out: ${firstLine(message)}`);
  }
  if (/Target page, context or browser has been closed|Browser has been closed/i.test(message)) {
    return failure(409, "local_browser_closed", "The browser was closed. Call browser_navigate to open a new one.");
  }
  return failure(422, "local_browser_action_failed", firstLine(message));
}

async function pageState(session: LocalBrowserSession, timeoutMs: number) {
  return { url: session.browser.page.url(), title: await session.browser.page.title(Math.min(timeoutMs, 2_000)) };
}

/**
 * Runs one reviewed Local Browser action for the calling agent run. The
 * gateway has already checked the grant, policy and approvals; this checks the
 * run binding and drives that run's own browser.
 */
/**
 * Returned with each navigation so an agent that meets a sign-in page knows
 * whether a person's sign-in would last and how that person signs in.
 */
/** Codes returned only when an action was refused before Chrome or a site was
 * touched. A recovery run may repeat such a call; every other failure keeps the
 * gateway's uncertain-outcome fence. */
export const LOCAL_BROWSER_REFUSAL_CODES = [
  "local_browser_site_busy", "local_browser_profile_busy", "local_browser_not_open",
  "local_browser_arguments_invalid", "local_browser_run_required", "local_browser_task_required",
  "local_browser_public_deployment", "local_browser_connection_not_found", "local_browser_tool_not_found",
  "local_browser_session_unreadable", "local_browser_handing_over",
] as const;

/** After a navigation, click or typing the page may already be on an exclusive
 * site another browser holds. The site was reached, so this is not a refusal. */
function claimSiteAfterAction(sessions: LocalBrowserSessions, owner: Parameters<LocalBrowserSessions["claimSite"]>[0], url: string) {
  try {
    sessions.claimSite(owner, url);
  } catch (error) {
    if (error instanceof LocalBrowserSessionError
      && (error.code === "local_browser_site_busy" || error.code === "local_browser_handing_over")) {
      throw failure(error.status, `${error.code}_after_action`, error.message);
    }
    throw error;
  }
}

const SIGN_IN_GUIDANCE = {
  saved: "This connection keeps sign-ins in a saved profile on the computer that runs CorpForge, and other runs may use it "
    + "at the same time. If a site needs a sign-in that only a person can do, never ask for the password: open the sign-in "
    + "page and call browser_hand_over so the person signs in there and closes the window; you are woken afterwards, "
    + "already signed in. Hand the page over before you fill it in: typed text does not reach the person's window.",
  fresh: "This connection uses a fresh Chrome profile, so sign-ins are lost when the browser closes. If a site needs a "
    + "sign-in that only a person can do, never ask for the password. Ask a connection manager to switch Local Browser to a "
    + "saved profile so a sign-in lasts; browser_hand_over can still give the person a window on this page for one-off checks. "
    + "Hand the page over before you fill it in: typed text does not reach the person's window.",
} as const;

const REOPENED_WINDOW = "The page was loaded again in a new visible window with the same cookies and local storage. Text typed in forms, "
  + "session storage and IndexedDB were not carried over.";
const pageNotLoaded = (url: string) => isWebUrl(url)
  ? `The page did not finish loading in the window, and reloading may not open it. Give the person its address: ${url}`
  : "The window is empty because your browser had no web page open.";

export async function executeLocalBrowserTool(input: LocalBrowserToolInput, sessions: LocalBrowserSessions = localBrowserSessions()) {
  if ((input.deploymentExposure ?? configuredDeploymentExposure()) === "public") {
    throw failure(403, "local_browser_public_deployment", "Local Browser is not available on a public deployment.");
  }
  if (input.connection.companyId !== input.binding.companyId) {
    throw failure(404, "local_browser_connection_not_found", "Connection not found.");
  }
  if (!input.binding.agentId || !input.binding.runId) {
    throw failure(409, "local_browser_run_required", "Local Browser actions run inside an agent run. Use them from a task.");
  }
  if (!isLocalBrowserToolName(input.toolName)) throw failure(404, "local_browser_tool_not_found", "Local Browser action not found.");
  const args = parseLocalBrowserArguments(input.toolName, input.parameters);
  if (!args) throw failure(422, "local_browser_arguments_invalid", "Invalid Local Browser action arguments.");

  const owner: LocalBrowserOwner = {
    companyId: input.binding.companyId, agentId: input.binding.agentId, runId: input.binding.runId, issueId: input.binding.issueId ?? null,
  };
  const deadlineAt = input.deadlineAt ?? Date.now() + 30_000;
  const remaining = () => Math.max(1_000, deadlineAt - Date.now() - DEADLINE_MARGIN_MS);
  const open = () => {
    const session = sessions.current(owner);
    if (!session) throw failure(409, "local_browser_not_open", "No browser is open for this run. Call browser_navigate first.");
    return session;
  };

  try {
    switch (input.toolName) {
      case "browser_navigate": {
        const profile = localBrowserProfileFor(input.connection);
        const session = await sessions.acquire(owner, remaining(), { profile });
        sessions.claimSite(owner, String(args.url));
        await session.browser.page.navigate(String(args.url), remaining());
        // A redirect can land on an exclusive site too.
        claimSiteAfterAction(sessions, owner, session.browser.page.url());
        const mode = profile ? "saved" : "fresh";
        return { ...await pageState(session, remaining()), profile: mode, signIn: SIGN_IN_GUIDANCE[mode] };
      }
      case "browser_snapshot": {
        const session = open();
        const snapshot = await session.browser.page.accessibilitySnapshot(remaining());
        return {
          ...await pageState(session, remaining()),
          snapshot: snapshot.slice(0, MAX_SNAPSHOT_CHARS),
          truncated: snapshot.length > MAX_SNAPSHOT_CHARS,
        };
      }
      case "browser_click": {
        const session = open();
        await session.browser.page.click(String(args.selector), remaining());
        claimSiteAfterAction(sessions, owner, session.browser.page.url());
        return pageState(session, remaining());
      }
      case "browser_type": {
        const session = open();
        await session.browser.page.fill(String(args.selector), String(args.text), remaining());
        if (args.submit === true) await session.browser.page.pressEnter(String(args.selector), remaining());
        claimSiteAfterAction(sessions, owner, session.browser.page.url());
        return pageState(session, remaining());
      }
      case "browser_screenshot": {
        const session = open();
        const path = await sessions.nextScreenshotPath(session);
        await session.browser.page.screenshot({ path, fullPage: args.fullPage === true, timeoutMs: remaining() });
        return { path, url: session.browser.page.url() };
      }
      case "browser_console": {
        const session = open();
        return { entries: [...session.console] };
      }
      case "browser_close":
        sessions.current(owner);
        return { closed: await sessions.release(owner.runId) };
      case "browser_hand_over": {
        if (!owner.issueId) {
          throw failure(409, "local_browser_task_required", "Handing the browser to a person needs a task to wake you on. Use it from a task.");
        }
        const session = open();
        const page = await pageState(session, remaining());
        const { closesAt, reopened, pageLoaded } = await sessions.handOver(owner, String(args.message), remaining());
        return {
          ...page,
          handedOver: true,
          pageLoaded,
          closesAt: new Date(closesAt).toISOString(),
          next: (reopened ? `${REOPENED_WINDOW} ` : "") + (pageLoaded ? "" : `${pageNotLoaded(page.url)} `)
            + "The window is now the person's and stays open after your run. If you need them to act before you continue, "
            + "end your turn now with the task in_review and a comment saying what to do in the window; CorpForge comments "
            + "and wakes you when they close it. If they only need the page, you may finish the task. Do not wait in this run.",
        };
      }
    }
  } catch (error) {
    throw actionFailure(error);
  }
}

type WindowConnection = { id: string; companyId: string; transport: string; config?: Record<string, unknown> };

function savedProfileFor(connection: WindowConnection, deploymentExposure: DeploymentExposure | undefined) {
  if ((deploymentExposure ?? configuredDeploymentExposure()) === "public") {
    throw failure(403, "local_browser_public_deployment", "Local Browser is not available on a public deployment.");
  }
  if (!isLocalBrowserConnection(connection)) throw failure(404, "local_browser_connection_not_found", "Connection not found.");
  const profile = localBrowserProfileFor(connection);
  if (!profile) {
    throw failure(409, "local_browser_profile_not_saved",
      "This connection starts a fresh browser for each run. Choose a saved profile to keep sign-ins.");
  }
  return profile;
}

/**
 * Deletes a removed connection's saved profile: its sign-ins must not outlive
 * the connection, where any agent on this computer could find them. Closes the
 * browser that holds the profile first. Checks the folder, not the current
 * mode, because a connection switched to a fresh profile keeps the old folder.
 */
export async function removeLocalBrowserProfile(
  connection: { id: string },
  sessions: LocalBrowserSessions = localBrowserSessions(),
  directory: (connectionId: string) => string = localBrowserProfileDirectory,
): Promise<void> {
  await sessions.closeProfile(connection.id);
  // Chrome can keep files locked for a moment after it exits on Windows.
  await fs.rm(directory(connection.id), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/**
 * How the connection's saved profile is shared, which sites one browser uses
 * at a time, and whether a person's window is open or a run holds it.
 */
export async function localBrowserWindowState(
  connection: WindowConnection, sessions: LocalBrowserSessions = localBrowserSessions(),
): Promise<LocalBrowserWindowState> {
  const profile = isLocalBrowserConnection(connection) ? localBrowserProfileFor(connection) : null;
  if (!profile) return { profile: "fresh", window: { state: "closed" } };
  return {
    profile: "saved", sharing: profile.sharing, exclusiveSites: await sessions.exclusiveSites(profile),
    window: sessions.profileState(profile.key),
  };
}

/**
 * Opens a visible Chrome window on the connection's saved profile, on the
 * computer that runs CorpForge, so a person can sign in to sites for agents.
 */
export async function openLocalBrowserWindow(input: {
  connection: WindowConnection; userId: string; deploymentExposure?: DeploymentExposure;
}, sessions: LocalBrowserSessions = localBrowserSessions()) {
  const profile = savedProfileFor(input.connection, input.deploymentExposure);
  try {
    await sessions.openForPerson(profile, input.userId, 30_000);
  } catch (error) {
    throw actionFailure(error);
  }
  return await localBrowserWindowState(input.connection, sessions);
}

/** Closes the person's window on the saved profile. Closing a closed window is not an error. */
export async function closeLocalBrowserWindow(input: {
  connection: WindowConnection; deploymentExposure?: DeploymentExposure;
}, sessions: LocalBrowserSessions = localBrowserSessions()) {
  const profile = savedProfileFor(input.connection, input.deploymentExposure);
  const closed = await sessions.closeForPerson(profile.key);
  return { closed, ...await localBrowserWindowState(input.connection, sessions) };
}
