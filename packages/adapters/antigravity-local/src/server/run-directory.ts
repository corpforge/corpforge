import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterRuntimeMcpServer } from "@corpforge/adapter-utils";
import {
  isCorpforgeSkillSourceMissing,
  materializeCorpforgeSkillCopy,
  readCorpforgeRuntimeSkillEntries,
  resolveLegacyCorpforgeDesiredSkillNames,
} from "@corpforge/adapter-utils/server-utils";

const AGY_QUALIFIED_TOOL_NAME_LIMIT = 59;
const MCP_SERVER_NAME_LIMIT = 24;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export interface AntigravityRunDirectory {
  root: string;
  skillsRoot: string;
  skillNames: string[];
  mcpServerNames: string[];
}

function buildMcpServers(servers: AdapterRuntimeMcpServer[]): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    const base = server.name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^[_-]+/, "")
      .slice(0, MCP_SERVER_NAME_LIMIT)
      .replace(/[_-]+$/, "") || "corpforge_mcp";
    let name = base;
    for (let suffix = 2; name in mcpServers; suffix += 1) name = `${base}_${suffix}`;
    mcpServers[name] = {
      serverUrl: server.url,
      headers: {
        Authorization: `Bearer ${server.token}`,
        "X-Corpforge-Tool-Name-Max-Length": String(AGY_QUALIFIED_TOOL_NAME_LIMIT - name.length),
      },
    };
  }
  return mcpServers;
}

export async function removeAntigravityRunDirectory(
  root: string,
  onLog: AdapterExecutionContext["onLog"],
): Promise<void> {
  try {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    await onLog(
      "stderr",
      `[corpforge] Could not remove the run directory ${root}. Delete it: it can hold connection tokens. ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

export async function prepareAntigravityRunDirectory(input: {
  config: Record<string, unknown>;
  servers: AdapterRuntimeMcpServer[];
  onLog: AdapterExecutionContext["onLog"];
}): Promise<AntigravityRunDirectory | null> {
  const entries = await readCorpforgeRuntimeSkillEntries(input.config, moduleDir);
  const desired = new Set(resolveLegacyCorpforgeDesiredSkillNames(input.config, entries));
  const selected = entries.filter((entry) => desired.has(entry.key) && !isCorpforgeSkillSourceMissing(entry));
  if (selected.length === 0 && input.servers.length === 0) return null;

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "corpforge-antigravity-run-"));
  try {
    const agentsDir = path.join(root, ".agents");
    const skillsRoot = path.join(agentsDir, "skills");
    await fs.mkdir(skillsRoot, { recursive: true });
    const skillNames: string[] = [];
    for (const entry of selected) {
      try {
        await materializeCorpforgeSkillCopy(entry.source, path.join(skillsRoot, entry.runtimeName));
        skillNames.push(entry.runtimeName);
      } catch (err) {
        await input.onLog(
          "stderr",
          `[corpforge] Failed to prepare Antigravity skill "${entry.key}": ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
    const mcpServers = buildMcpServers(input.servers);
    if (input.servers.length > 0) {
      await fs.writeFile(path.join(agentsDir, "mcp_config.json"), JSON.stringify({ mcpServers }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
    }
    return { root, skillsRoot, skillNames, mcpServerNames: Object.keys(mcpServers) };
  } catch (err) {
    await removeAntigravityRunDirectory(root, input.onLog);
    throw err;
  }
}
