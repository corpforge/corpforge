import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { asString } from "@corpforge/adapter-utils/server-utils";
import { models as fallbackModels } from "../index.js";

const execFileAsync = promisify(execFile);

export const MIN_ANTIGRAVITY_VERSION = "1.5.32";

export const ANTIGRAVITY_DEFAULT_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: "true", NO_COLOR: "1" };

async function isFile(candidate: string): Promise<boolean> {
  return fs.stat(candidate).then((stat) => stat.isFile()).catch(() => false);
}

export async function resolveAntigravityCommand(
  config: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const configured = asString(config.command, "").trim();
  if (configured) return configured;
  if (platform !== "win32") return "agy";
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const segment of pathValue.split(path.delimiter)) {
    if (segment && (await isFile(path.join(segment, "agy.exe")))) return "agy";
  }
  const installed = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe") : "";
  return installed && (await isFile(installed)) ? installed : "agy";
}

export function parseAntigravityModelList(stdout: string): Array<{ id: string; label: string }> {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [id = "", name = ""] = line.split("\t").map((part) => part.trim());
    return /^\S+$/.test(id) && name ? [{ id, label: name }] : [];
  });
}

export async function listAntigravityModels(): Promise<Array<{ id: string; label: string }>> {
  try {
    const { stdout } = await execFileAsync(await resolveAntigravityCommand({}), ["models"], {
      timeout: 15_000,
      windowsHide: true,
      env: { ...ANTIGRAVITY_DEFAULT_ENV, ...process.env },
    });
    const discovered = parseAntigravityModelList(stdout);
    return discovered.length > 0 ? discovered : fallbackModels;
  } catch {
    return fallbackModels;
  }
}

export function parseAntigravityVersion(stdout: string): string | null {
  return /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1] ?? null;
}

export function isSupportedAntigravityVersion(version: string): boolean {
  const actual = version.split(".").map(Number);
  const minimum = MIN_ANTIGRAVITY_VERSION.split(".").map(Number);
  for (let index = 0; index < minimum.length; index += 1) {
    const difference = (actual[index] ?? 0) - minimum[index]!;
    if (difference !== 0) return difference > 0;
  }
  return true;
}
