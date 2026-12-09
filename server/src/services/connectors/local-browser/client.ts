import type { DeploymentExposure } from "@corpforge/shared";
import { loadConfig } from "../../../config.js";
import { HttpError } from "../../../errors.js";
import { nativeRestFailure as failure } from "../../native-rest-client.js";
import { isLocalBrowserToolName, parseLocalBrowserArguments } from "./catalog.js";
import { LocalBrowserLaunchError, playwrightChromeLauncher } from "./launcher.js";
import {
  LocalBrowserSessionError, createLocalBrowserSessions, type LocalBrowserOwner, type LocalBrowserSession, type LocalBrowserSessions,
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
export function localBrowserSessions(): LocalBrowserSessions {
  defaultSessions ??= createLocalBrowserSessions({ launcher: playwrightChromeLauncher() });
  return defaultSessions;
}

/** Closes every open browser; called when the server shuts down. */
export async function closeLocalBrowsers(): Promise<void> {
  await defaultSessions?.closeAll();
}

type Binding = { companyId: string; agentId: string | null; runId?: string | null; issueId?: string | null };

export interface LocalBrowserToolInput {
  binding: Binding;
  connection: { companyId: string };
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
        const session = await sessions.acquire(owner, remaining());
        await session.browser.page.navigate(String(args.url), remaining());
        return pageState(session, remaining());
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
        return pageState(session, remaining());
      }
      case "browser_type": {
        const session = open();
        await session.browser.page.fill(String(args.selector), String(args.text), remaining());
        if (args.submit === true) await session.browser.page.pressEnter(String(args.selector), remaining());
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
    }
  } catch (error) {
    throw actionFailure(error);
  }
}
