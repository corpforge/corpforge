import { createHash } from "node:crypto";

// Claude includes this namespace in its 128-character tool-name limit.
// Gateway punctuation is normalized one-for-one by the MCP client.
export const ASSIGNED_MCP_SERVER_NAME = "corpforge-assigned";
export const MAX_GATEWAY_TOOL_NAME_LENGTH = 128 - `mcp__${ASSIGNED_MCP_SERVER_NAME}__`.length;

/** Preserve existing short names; aliases still resolve through gateway metadata. */
export function boundedMcpToolName(name: string, identity: readonly string[]): string {
  if (name.length <= MAX_GATEWAY_TOOL_NAME_LENGTH) return name;
  const hash = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
  const separator = name.indexOf(":");
  const namespace = name.slice(0, separator < 0 ? name.length : separator).slice(0, 32);
  const tool = separator < 0 ? "tool" : name.slice(separator + 1);
  const budget = MAX_GATEWAY_TOOL_NAME_LENGTH - namespace.length - hash.length - 2;
  return `${namespace}:${tool.slice(0, budget)}-${hash}`;
}

export const TOOL_NAME_MAX_LENGTH_HEADER = "x-corpforge-tool-name-max-length";
export const MIN_PORTABLE_TOOL_NAME_LENGTH = 24;
export const MAX_PORTABLE_TOOL_NAME_LENGTH = 128;

export function portableMcpToolName(name: string, maxLength: number): string {
  if (name.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(name)) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
  const action = name.slice(name.lastIndexOf(":") + 1).replace(/[^A-Za-z0-9_-]+/g, "-");
  const readable = action.slice(0, maxLength - hash.length - 1).replace(/^[-_]+|[-_]+$/g, "") || "tool";
  return `${readable}-${hash}`;
}

export function resolveMcpToolName(names: readonly string[], requested: string, maxLength: number): string | null {
  const matches = new Set(names.filter((name) => name === requested || portableMcpToolName(name, maxLength) === requested));
  if (matches.size > 1) return null;
  return [...matches][0] ?? requested;
}
