import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { asString } from "@corpforge/adapter-utils/server-utils";
import { models as fallbackModels } from "../index.js";

const execFileAsync = promisify(execFile);

async function isFile(candidate: string): Promise<boolean> {
  return fs.stat(candidate).then((stat) => stat.isFile()).catch(() => false);
}

/**
 * The command to launch Kiro. A configured `command` always wins. The Windows
 * installer puts the binary in %LOCALAPPDATA%\Kiro-Cli, which a server started
 * before the install (or as a service) does not have on PATH.
 */
export async function resolveKiroCommand(
  config: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const configured = asString(config.command, "").trim();
  if (configured) return configured;
  if (platform !== "win32") return "kiro-cli";
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const segment of pathValue.split(path.delimiter)) {
    if (segment && (await isFile(path.join(segment, "kiro-cli.exe")))) return "kiro-cli";
  }
  const installed = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Kiro-Cli", "kiro-cli.exe") : "";
  return installed && (await isFile(installed)) ? installed : "kiro-cli";
}

export function parseKiroModelList(stdout: string): Array<{ id: string; label: string }> {
  try {
    const parsed = JSON.parse(stdout) as { models?: Array<{ model_id?: unknown; model_name?: unknown }> };
    return (parsed.models ?? []).flatMap((model) => {
      const id = typeof model.model_id === "string" ? model.model_id.trim() : "";
      if (!id) return [];
      const name = typeof model.model_name === "string" ? model.model_name.trim() : "";
      return [{ id, label: id === "auto" ? "Auto" : name || id }];
    });
  } catch {
    return [];
  }
}

/** Models the installed CLI offers this account, or the built-in list. */
export async function listKiroModels(): Promise<Array<{ id: string; label: string }>> {
  try {
    const { stdout } = await execFileAsync(await resolveKiroCommand({}), ["chat", "--list-models", "-f", "json"], {
      timeout: 10_000,
      windowsHide: true,
    });
    const discovered = parseKiroModelList(stdout);
    return discovered.length > 0 ? discovered : fallbackModels;
  } catch {
    return fallbackModels;
  }
}
