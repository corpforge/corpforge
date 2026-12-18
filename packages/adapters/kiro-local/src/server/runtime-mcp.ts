import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterRuntimeMcpServer } from "@corpforge/adapter-utils";

export interface KiroRuntimeMcp {
  agentName: string;
  agentFile: string;
  serverNames: string[];
  /** Bearer tokens for the Kiro process only. Keep them out of prompts and logs. */
  env: Record<string, string>;
}

/** The same rule Kiro uses: an absolute KIRO_HOME replaces `~/.kiro`. */
function resolveKiroHome(env: Record<string, string>): string {
  const configured = env.KIRO_HOME?.trim();
  if (configured && path.isAbsolute(configured)) return path.resolve(configured);
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME)?.trim();
  return path.join(home || os.homedir(), ".kiro");
}

export function hasKiroAgentArg(args: string[]): boolean {
  return args.some((arg) => arg === "--agent" || arg.startsWith("--agent="));
}

/**
 * Kiro has no flag for MCP servers, so the run's CorpForge gateways go into an
 * agent file that only this run selects. The file holds `${VAR}` references,
 * which Kiro expands in headers; the tokens stay in the process environment.
 */
export async function prepareKiroRuntimeMcp(input: {
  runId: string;
  servers: AdapterRuntimeMcpServer[];
  env: Record<string, string>;
}): Promise<KiroRuntimeMcp | null> {
  if (input.servers.length === 0) return null;
  const agentName = `corpforge-run-${input.runId.replace(/[^A-Za-z0-9_-]+/g, "-")}`;
  const mcpServers: Record<string, unknown> = {};
  const env: Record<string, string> = {};
  input.servers.forEach((server, index) => {
    const base = server.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[_-]+|[_-]+$/g, "") || "corpforge_mcp";
    let name = base;
    for (let suffix = 2; name in mcpServers; suffix += 1) name = `${base}_${suffix}`;
    const tokenKey = `CORPFORGE_RUNTIME_MCP_TOKEN_${index + 1}`;
    env[tokenKey] = server.token;
    mcpServers[name] = {
      type: "http",
      url: server.url,
      headers: { Authorization: `Bearer \${${tokenKey}}` },
    };
  });
  const agentsDir = path.join(resolveKiroHome(input.env), "agents");
  const agentFile = path.join(agentsDir, `${agentName}.json`);
  await fs.mkdir(agentsDir, { recursive: true });
  await fs.writeFile(
    agentFile,
    JSON.stringify({
      name: agentName,
      description: "CorpForge run. Removed when the run ends.",
      tools: ["*"],
      includeMcpJson: true,
      mcpServers,
    }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );
  return { agentName, agentFile, serverNames: Object.keys(mcpServers), env };
}
