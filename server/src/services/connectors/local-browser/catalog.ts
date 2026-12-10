import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

/**
 * Local Browser drives a Chrome window on the computer that runs CorpForge.
 * It has no hosted API and no credential: the connection only records that a
 * company allows its agents to use that browser. The URL is an identity marker
 * for the connection and is never fetched.
 */
export const LOCAL_BROWSER_SLUG = "local-browser";
export const LOCAL_BROWSER_METHOD = "this-computer";
export const LOCAL_BROWSER_CONNECTION_URL = "https://local-browser.corpforge.invalid/";

export function isLocalBrowserConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api" && connection.config?.sourceTemplateKey === LOCAL_BROWSER_SLUG
    && connection.config.connectionMethodKey === LOCAL_BROWSER_METHOD && connection.config.url === LOCAL_BROWSER_CONNECTION_URL;
}

const selector = z.string().min(1).max(2_048)
  .describe("A Playwright selector, for example `role=button[name=\"Sign in\"]`, `text=Continue` or a CSS selector. Take a snapshot first to see roles and names.");

const operations = [
  {
    name: "browser_navigate", risk: "write",
    description: "Open a URL in this run's browser, starting the browser if needed. Waits for the page to load and returns its URL and title.",
    schema: z.object({ url: z.string().url().max(8_192).refine(value => /^https?:\/\//i.test(value), "Use an http or https URL.") }).strict(),
  },
  {
    name: "browser_snapshot", risk: "read",
    description: "Return the current page's URL, title and accessibility tree (roles, names and text) for choosing selectors.",
    schema: z.object({}).strict(),
  },
  {
    name: "browser_click", risk: "write",
    description: "Click the element matched by a selector. Waits for it to be visible and enabled.",
    schema: z.object({ selector }).strict(),
  },
  {
    name: "browser_type", risk: "write",
    description: "Replace the text of the input matched by a selector. Set submit to press Enter afterwards.",
    schema: z.object({ selector, text: z.string().max(32_768), submit: z.boolean().optional() }).strict(),
  },
  {
    name: "browser_screenshot", risk: "read",
    description: "Save a PNG screenshot of the current page on the computer that runs CorpForge and return its file path.",
    schema: z.object({ fullPage: z.boolean().optional() }).strict(),
  },
  {
    name: "browser_console", risk: "read",
    description: "Return recent console messages and uncaught page errors from this run's browser, oldest first.",
    schema: z.object({}).strict(),
  },
  {
    name: "browser_close", risk: "write",
    description: "Close this run's browser. A fresh profile is deleted; a saved profile keeps its sign-ins and is released for other runs or a person. The browser also closes when the run ends.",
    schema: z.object({}).strict(),
  },
] as const;

export type LocalBrowserToolName = typeof operations[number]["name"];

export const LOCAL_BROWSER_TOOLS = operations.map(({ name, description, risk, schema }) => ({
  name, title: name, description, inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: false, idempotentHint: risk === "read", openWorldHint: true },
}));

export function localBrowserRisk(name: string): "read" | "write" | "destructive" {
  return operations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const contracts = new Map<string, { versionHash: string; schemaHash: string; riskLevel: string }>(LOCAL_BROWSER_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, localBrowserRisk(tool.name)), schemaHash: stableHash(tool.inputSchema), riskLevel: localBrowserRisk(tool.name),
}]));

export const isLocalBrowserToolName = (name: string): name is LocalBrowserToolName => contracts.has(name);

export function isCurrentLocalBrowserEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }) {
  const current = contracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

/** Parses arguments against the reviewed schema; returns null when they do not match. */
export function parseLocalBrowserArguments(name: LocalBrowserToolName, parameters: unknown): Record<string, unknown> | null {
  const operation = operations.find(entry => entry.name === name);
  const parsed = operation?.schema.safeParse(parameters ?? {});
  return parsed?.success ? parsed.data as Record<string, unknown> : null;
}
