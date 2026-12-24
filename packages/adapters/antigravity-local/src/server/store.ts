import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ANTIGRAVITY_STORE_NAME = "corpforge-antigravity";

export const STORE_UNSUPPORTED_CODE = "antigravity_store_unsupported";
export const STORE_UNSUPPORTED_MESSAGE =
  "This Antigravity CLI version does not accept --app_data_dir, so CorpForge cannot keep its conversations apart from yours.";
export const STORE_UNSUPPORTED_HINT = "Run `agy update` on the CorpForge host.";

export async function buildAntigravityStoreArgs(env: NodeJS.ProcessEnv): Promise<string[]> {
  const configuredHome = (process.platform === "win32" ? env.USERPROFILE : env.HOME)?.trim();
  const settings = path.join(configuredHome || os.homedir(), ".gemini", "antigravity-cli", "settings.json");
  const hasSettings = await fs.stat(settings).then((stat) => stat.isFile()).catch(() => false);
  return [`--app_data_dir=${ANTIGRAVITY_STORE_NAME}`, ...(hasSettings ? ["--settings", settings] : [])];
}

export function isAntigravityStoreUnsupportedError(stderr: string): boolean {
  return /flags? provided but not defined: -{1,2}app_data_dir\b/i.test(stderr);
}
