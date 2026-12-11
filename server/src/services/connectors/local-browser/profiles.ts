import path from "node:path";
import { resolveCorpforgeInstanceRoot } from "../../../home-paths.js";
import type { LocalBrowserProfile } from "./sessions.js";

export type LocalBrowserProfileMode = "fresh" | "saved";

const CONNECTION_ID = /^[0-9a-f-]{36}$/i;

function methodConfig(config: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const value = config?.methodConfig;
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A connection uses a fresh profile per run unless its owner chose a saved one. */
export function localBrowserProfileMode(config: Record<string, unknown> | null | undefined): LocalBrowserProfileMode {
  return methodConfig(config).profile === "saved" ? "saved" : "fresh";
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
  return { key: connection.id, companyId: connection.companyId, userDataDir: localBrowserProfileDirectory(connection.id, root) };
}
