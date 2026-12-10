import { DAYTONA_TOOLS, daytonaClient, daytonaRisk, executeDaytonaTool, isCurrentDaytonaCatalogEntry, isDaytonaConnection, isDaytonaToolName } from "./daytona.js";
import type { NativeCatalogEntry, NativeRestRequest } from "./native-rest-client.js";
import { ONEPASSWORD_TOOLS, isOnePasswordConnection, isOnePasswordToolName, onePasswordRisk, isCurrentOnePasswordEntry } from "./connectors/onepassword/catalog.js";
import { callOnePassword, executeOnePasswordTool } from "./connectors/onepassword/client.js";
import { UNIKRAFT_DEFAULT_METRO, UNIKRAFT_TOOLS, executeUnikraftTool, isCurrentUnikraftCatalogEntry, isUnikraftConnection,
  isUnikraftToolName, unikraftClient, unikraftRisk } from "./connectors/unikraft/client.js";
import { LOCAL_BROWSER_SLUG, LOCAL_BROWSER_TOOLS, isCurrentLocalBrowserEntry, isLocalBrowserConnection, isLocalBrowserToolName,
  localBrowserRisk } from "./connectors/local-browser/catalog.js";
import { executeLocalBrowserTool, LOCAL_BROWSER_REFUSAL_CODES, removeLocalBrowserProfile } from "./connectors/local-browser/client.js";
import type { DeploymentExposure } from "@corpforge/shared";

type ConnectionShape = { transport: string; config?: Record<string, unknown> };
const methodConfig = (connection: ConnectionShape) => {
  const value = connection.config?.methodConfig;
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
};

/** A provider whose action catalog is generated from its published HTTP API
 * and executed by a CorpForge bridge rather than a remote MCP server. Shared
 * connection code consumes this contract instead of naming providers. */
export type NativeProviderCatalog = {
  slug: string;
  name: string;
  tools: typeof DAYTONA_TOOLS;
  isConnection(connection: ConnectionShape): boolean;
  isToolName(name: string): boolean;
  risk(name: string): "read" | "write" | "destructive";
  isCurrentEntry(entry: NativeCatalogEntry): boolean;
  probe(connection: ConnectionShape, headers: Record<string, string>, request: NativeRestRequest): Promise<unknown>;
  execute(input: NativeProviderExecuteInput): Promise<unknown>;
  /** Writes change provider session state rather than an external record, so
   * repeating one with the same arguments is a new action. The gateway then
   * keeps governance but does not replay an earlier result for the same run. */
  repeatableWrites?: boolean;
  /** Error codes (`HttpError` details `code`) the provider returns only when it
   * refused an action before acting. The gateway records them as the failure
   * code, and a recovery run may repeat such a call. Never list a code that can
   * follow a partial or upstream effect; an upstream 4xx is not a refusal. */
  refusalCodes?: readonly string[];
  /** Deletes provider state kept on this computer after the connection is
   * removed and every access path is closed. Removal logs a failure and goes on. */
  onConnectionRemoved?(connection: { id: string; companyId: string }): Promise<void>;
};

/** What the gateway hands a provider for one action. `deploymentExposure`
 * lets a provider that acts on the host refuse public deployments; providers
 * that call a hosted API ignore it. */
export type NativeProviderExecuteInput = Parameters<typeof executeDaytonaTool>[0] & { deploymentExposure?: DeploymentExposure };

export const NATIVE_PROVIDER_CATALOGS: readonly NativeProviderCatalog[] = [
  {
    slug: "1password", name: "1Password", tools: ONEPASSWORD_TOOLS,
    isConnection: isOnePasswordConnection, isToolName: isOnePasswordToolName, risk: onePasswordRisk, isCurrentEntry: isCurrentOnePasswordEntry,
    probe: (_connection, headers) => callOnePassword(headers, "onepassword_list_vaults", {}, 15_000),
    execute: executeOnePasswordTool,
  },
  {
    slug: "daytona", name: "Daytona", tools: DAYTONA_TOOLS,
    isConnection: isDaytonaConnection, isToolName: isDaytonaToolName, risk: daytonaRisk, isCurrentEntry: isCurrentDaytonaCatalogEntry,
    probe: (connection, headers, request) => daytonaClient(headers, request, methodConfig(connection).organizationId).probe(),
    execute: executeDaytonaTool,
  },
  {
    slug: "unikraft", name: "Unikraft", tools: UNIKRAFT_TOOLS,
    isConnection: isUnikraftConnection, isToolName: isUnikraftToolName, risk: unikraftRisk, isCurrentEntry: isCurrentUnikraftCatalogEntry,
    probe: (connection, headers, request) => unikraftClient(headers, request, methodConfig(connection).metro ?? UNIKRAFT_DEFAULT_METRO).probe(),
    execute: executeUnikraftTool,
  },
  {
    slug: LOCAL_BROWSER_SLUG, name: "Local Browser", tools: LOCAL_BROWSER_TOOLS,
    isConnection: isLocalBrowserConnection, isToolName: isLocalBrowserToolName, risk: localBrowserRisk, isCurrentEntry: isCurrentLocalBrowserEntry,
    // No hosted API to verify. Setup must not start a browser on the host.
    probe: async () => ({ available: true }),
    execute: (input) => executeLocalBrowserTool(input),
    // Navigating to the same page again, or after closing the browser, is a new step.
    repeatableWrites: true,
    refusalCodes: LOCAL_BROWSER_REFUSAL_CODES,
    // The saved profile keeps sign-ins; they must go with the connection.
    onConnectionRemoved: removeLocalBrowserProfile,
  },
];

export const NATIVE_PROVIDER_SLUGS: readonly string[] = NATIVE_PROVIDER_CATALOGS.map(provider => provider.slug);

export function nativeProviderCatalogFor(connection: ConnectionShape): NativeProviderCatalog | null {
  return NATIVE_PROVIDER_CATALOGS.find(provider => provider.isConnection(connection)) ?? null;
}

export function nativeProviderCatalogForSlug(slug: unknown): NativeProviderCatalog | null {
  return NATIVE_PROVIDER_CATALOGS.find(provider => provider.slug === slug) ?? null;
}
