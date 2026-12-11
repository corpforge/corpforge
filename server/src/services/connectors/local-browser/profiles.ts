import path from "node:path";
import { resolveCorpforgeInstanceRoot } from "../../../home-paths.js";
import type { LocalBrowserProfile } from "./sessions.js";

export type LocalBrowserProfileMode = "fresh" | "saved";
/** How runs share a saved profile: each from its own copy of the sign-ins, or one at a time. */
export type LocalBrowserSharing = "parallel" | "one";

const CONNECTION_ID = /^[0-9a-f-]{36}$/i;
const SITE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const MAX_EXCLUSIVE_SITES = 100;

function methodConfig(config: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const value = config?.methodConfig;
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A connection uses a fresh profile per run unless its owner chose a saved one. */
export function localBrowserProfileMode(config: Record<string, unknown> | null | undefined): LocalBrowserProfileMode {
  return methodConfig(config).profile === "saved" ? "saved" : "fresh";
}

/** Runs share a saved profile in parallel unless its owner chose one at a time. */
export function localBrowserSharing(config: Record<string, unknown> | null | undefined): LocalBrowserSharing {
  return methodConfig(config).sharing === "one" ? "one" : "parallel";
}

/**
 * A site as CorpForge compares it: a lower-case host name without a leading
 * dot, port or path. Returns null for anything that is not a host name.
 */
export function normalizeLocalBrowserSite(value: string): string | null {
  let site = value.trim().toLowerCase();
  if (!site) return null;
  site = site.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^\*?\./, "").replace(/\.$/, "");
  return SITE.test(site) ? site : null;
}

/** Sites the connection owner listed as exclusive, normalized, without duplicates. */
export function localBrowserExclusiveSites(config: Record<string, unknown> | null | undefined): string[] {
  const raw = methodConfig(config).exclusiveSites;
  if (typeof raw !== "string") return [];
  const sites = raw.split(/[\s,]+/).map(normalizeLocalBrowserSite).filter((site): site is string => site !== null);
  return [...new Set(sites)].slice(0, MAX_EXCLUSIVE_SITES);
}

/** Folder that keeps one connection's saved profile, under this instance. */
export function localBrowserProfileDirectory(connectionId: string, root: () => string = resolveCorpforgeInstanceRoot): string {
  if (!CONNECTION_ID.test(connectionId)) throw new Error("Invalid Local Browser connection id");
  return path.join(root(), "local-browser", "profiles", connectionId);
}

/** The saved profile a connection's browsers use, or null for a fresh profile per run. */
export function localBrowserProfileFor(
  connection: { id?: string | null; companyId: string; config?: Record<string, unknown> | null },
  root: () => string = resolveCorpforgeInstanceRoot,
): LocalBrowserProfile | null {
  if (!connection.id || localBrowserProfileMode(connection.config) !== "saved") return null;
  return {
    key: connection.id, companyId: connection.companyId, userDataDir: localBrowserProfileDirectory(connection.id, root),
    sharing: localBrowserSharing(connection.config), exclusiveSites: localBrowserExclusiveSites(connection.config),
  };
}
