import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ANTIGRAVITY_STORE_NAME = "corpforge-antigravity";
const SESSION_FILE_RE = /^antigravity-oauth-token[a-z-]*$/;

export const STORE_UNSUPPORTED_CODE = "antigravity_store_unsupported";
export const STORE_UNSUPPORTED_MESSAGE =
  "This Antigravity CLI version does not accept --app_data_dir, so CorpForge cannot keep its conversations apart from yours.";
export const STORE_UNSUPPORTED_HINT = "Run `agy update` on the CorpForge host.";

export interface AntigravityStore {
  args: string[];
  sessionLinkError: string | null;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function listSessionFiles(store: string): Promise<string[]> {
  const names = await fs.readdir(store).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return names.filter((name) => SESSION_FILE_RE.test(name));
}

async function linkSessionFile(target: string, link: string): Promise<string | null> {
  const isLinked = async () => (await fs.readlink(link).catch(() => null)) === target;
  if (await isLinked()) return null;
  const temporary = `${link}.${randomUUID()}.tmp`;
  try {
    await fs.symlink(target, temporary, "file");
    await fs.rename(temporary, link);
    return null;
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    return (await isLinked()) ? null : errorText(error);
  }
}

async function shareUserSession(userStore: string, ownStore: string): Promise<string | null> {
  const shared = await listSessionFiles(userStore);
  for (const name of await listSessionFiles(ownStore)) {
    if (!shared.includes(name)) await fs.rm(path.join(ownStore, name), { force: true });
  }
  if (shared.length === 0) return null;
  await fs.mkdir(ownStore, { recursive: true, mode: 0o700 });
  const errors = await Promise.all(
    shared.map((name) => linkSessionFile(path.join(userStore, name), path.join(ownStore, name))),
  );
  return errors.find((error) => error !== null) ?? null;
}

export function buildAntigravityLoginStatusArgs(storeArgs: string[]): string[] {
  return [...storeArgs, "--no-server", "login", "--status"];
}

export async function prepareAntigravityStore(env: NodeJS.ProcessEnv): Promise<AntigravityStore> {
  const configuredHome = (process.platform === "win32" ? env.USERPROFILE : env.HOME)?.trim();
  const geminiHome = path.join(configuredHome || os.homedir(), ".gemini");
  const userStore = path.join(geminiHome, "antigravity-cli");
  const sessionLinkError = await shareUserSession(userStore, path.join(geminiHome, ANTIGRAVITY_STORE_NAME)).catch(errorText);
  const settings = path.join(userStore, "settings.json");
  const hasSettings = await fs.stat(settings).then((stat) => stat.isFile()).catch(() => false);
  return {
    args: [`--app_data_dir=${ANTIGRAVITY_STORE_NAME}`, ...(hasSettings ? ["--settings", settings] : [])],
    sessionLinkError,
  };
}

export function isAntigravityStoreUnsupportedError(stderr: string): boolean {
  return /flags? provided but not defined: -{1,2}app_data_dir\b/i.test(stderr);
}
