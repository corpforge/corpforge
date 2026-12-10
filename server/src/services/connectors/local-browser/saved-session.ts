import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { deriveLocalEncryptedInstanceSecret } from "../../../secrets/local-encrypted-provider.js";
import type { LocalBrowserCookie, LocalBrowserStorageState } from "./launcher.js";

/**
 * The sign-ins of a saved profile, kept by CorpForge rather than by Chrome so
 * that every run can start its own browser from them at the same time.
 */
export interface SavedLocalBrowserSession {
  state: LocalBrowserStorageState;
  /** Sites seen changing their sign-in cookie during a run; one run at a time uses them. */
  rotatingSites: string[];
}

/** What a browser changed in its sign-ins since it started. */
export interface LocalBrowserStateChanges {
  cookies: LocalBrowserCookie[];
  removedCookies: string[];
  storage: Array<{ origin: string; name: string; value: string | null }>;
}

export const EMPTY_STORAGE_STATE: LocalBrowserStorageState = Object.freeze({ cookies: [], origins: [] }) as LocalBrowserStorageState;
const FILE_NAME = "corpforge-session.enc";
const FORMAT_VERSION = 1;

const cookieKey = (cookie: Pick<LocalBrowserCookie, "domain" | "path" | "name">) => `${cookie.domain}\t${cookie.path}\t${cookie.name}`;
const sameCookie = (a: LocalBrowserCookie, b: LocalBrowserCookie) =>
  a.value === b.value && a.expires === b.expires && a.httpOnly === b.httpOnly && a.secure === b.secure && a.sameSite === b.sameSite;

function storageMap(state: LocalBrowserStorageState) {
  const map = new Map<string, Map<string, string>>();
  for (const origin of state.origins) map.set(origin.origin, new Map(origin.localStorage.map(item => [item.name, item.value])));
  return map;
}

/** The cookies and local storage a browser added, changed or removed since `base`. */
export function stateChanges(base: LocalBrowserStorageState, current: LocalBrowserStorageState): LocalBrowserStateChanges {
  const before = new Map(base.cookies.map(cookie => [cookieKey(cookie), cookie]));
  const after = new Map(current.cookies.map(cookie => [cookieKey(cookie), cookie]));
  const cookies = current.cookies.filter(cookie => { const old = before.get(cookieKey(cookie)); return !old || !sameCookie(old, cookie); });
  const removedCookies = [...before.keys()].filter(key => !after.has(key));
  const storage: LocalBrowserStateChanges["storage"] = [];
  const oldStorage = storageMap(base);
  const newStorage = storageMap(current);
  for (const [origin, items] of newStorage) {
    const old = oldStorage.get(origin);
    for (const [name, value] of items) if (old?.get(name) !== value) storage.push({ origin, name, value });
  }
  for (const [origin, items] of oldStorage) {
    const now = newStorage.get(origin);
    for (const name of items.keys()) if (!now?.has(name)) storage.push({ origin, name, value: null });
  }
  return { cookies, removedCookies, storage };
}

export const hasStateChanges = (changes: LocalBrowserStateChanges) =>
  changes.cookies.length > 0 || changes.removedCookies.length > 0 || changes.storage.length > 0;

/**
 * Applies one browser's changes to the saved sign-ins. Only what that browser
 * changed is written, so a long run does not undo a newer sign-in from
 * another browser with the copy it started from.
 */
export function applyStateChanges(state: LocalBrowserStorageState, changes: LocalBrowserStateChanges): LocalBrowserStorageState {
  const cookies = new Map(state.cookies.map(cookie => [cookieKey(cookie), cookie]));
  for (const key of changes.removedCookies) cookies.delete(key);
  for (const cookie of changes.cookies) cookies.set(cookieKey(cookie), cookie);
  const storage = storageMap(state);
  for (const change of changes.storage) {
    const items = storage.get(change.origin) ?? new Map<string, string>();
    if (change.value === null) items.delete(change.name); else items.set(change.name, change.value);
    if (items.size) storage.set(change.origin, items); else storage.delete(change.origin);
  }
  return {
    cookies: [...cookies.values()],
    origins: [...storage].map(([origin, items]) => ({ origin, localStorage: [...items].map(([name, value]) => ({ name, value })) })),
  };
}

/**
 * Sites whose sign-in cookie changed value while a run used them. Sign-in
 * cookies are the ones scripts cannot read (httpOnly); a site that replaces
 * one on use may revoke the session when an older copy is used again, so
 * runs must not use it in parallel.
 */
export function rotatingSitesIn(base: LocalBrowserStorageState, current: LocalBrowserStorageState): string[] {
  const before = new Map(base.cookies.map(cookie => [cookieKey(cookie), cookie]));
  const sites = new Set<string>();
  for (const cookie of current.cookies) {
    const old = before.get(cookieKey(cookie));
    if (old && cookie.httpOnly && old.value !== cookie.value) sites.add(cookie.domain.replace(/^\./, "").toLowerCase());
  }
  return [...sites];
}

/** The listed site a host belongs to (itself or a parent domain), or null. */
export function siteForHost(host: string, sites: Iterable<string>): string | null {
  const name = host.toLowerCase().replace(/\.$/, "");
  let match: string | null = null;
  for (const site of sites) {
    if ((name === site || name.endsWith(`.${site}`)) && (!match || site.length > match.length)) match = site;
  }
  return match;
}

function parseSession(value: unknown): SavedLocalBrowserSession {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const state = record.state && typeof record.state === "object" ? record.state as Partial<LocalBrowserStorageState> : {};
  return {
    state: { cookies: Array.isArray(state.cookies) ? state.cookies : [], origins: Array.isArray(state.origins) ? state.origins : [] },
    rotatingSites: Array.isArray(record.rotatingSites) ? record.rotatingSites.filter((site): site is string => typeof site === "string") : [],
  };
}

export class LocalBrowserSavedSessionError extends Error {
  constructor(message: string, readonly code: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "LocalBrowserSavedSessionError";
  }
}

export interface SavedSessionStoreDeps {
  /** 32-byte key; the default derives one for this purpose from the instance's local secret key. */
  key?: () => Buffer;
}

/**
 * Keeps each saved profile's sign-ins in one file in its folder, encrypted
 * with AES-256-GCM and bound to the connection id. Removing the connection
 * deletes the folder and the file with it. Writes to one profile run one at a
 * time in this process, so concurrent runs never lose each other's changes.
 */
export function createSavedSessionStore(deps: SavedSessionStoreDeps = {}) {
  const key = deps.key ?? (() => Buffer.from(deriveLocalEncryptedInstanceSecret("local-browser-saved-session:v1"), "base64url"));
  const queues = new Map<string, Promise<unknown>>();

  const fileFor = (directory: string) => path.join(directory, FILE_NAME);

  async function read(profile: { key: string; userDataDir: string }): Promise<SavedLocalBrowserSession | null> {
    let raw: string;
    try {
      raw = await fs.readFile(fileFor(profile.userDataDir), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new LocalBrowserSavedSessionError("CorpForge could not read the saved browser sign-ins.", "local_browser_session_unreadable", error);
    }
    try {
      const envelope = JSON.parse(raw) as { version: number; iv: string; tag: string; data: string };
      if (envelope.version !== FORMAT_VERSION) throw new Error(`Unsupported saved session version ${envelope.version}`);
      const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(envelope.iv, "base64"));
      decipher.setAAD(Buffer.from(profile.key));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString("utf8");
      return parseSession(JSON.parse(plain));
    } catch (error) {
      throw new LocalBrowserSavedSessionError(
        "The saved browser sign-ins cannot be read with this instance's key. Remove and reconnect Local Browser, then sign in again.",
        "local_browser_session_unreadable", error);
    }
  }

  async function write(profile: { key: string; userDataDir: string }, session: SavedLocalBrowserSession) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(), iv);
    cipher.setAAD(Buffer.from(profile.key));
    const data = Buffer.concat([cipher.update(JSON.stringify(session), "utf8"), cipher.final()]);
    const envelope = { version: FORMAT_VERSION, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
    await fs.mkdir(profile.userDataDir, { recursive: true });
    const file = fileFor(profile.userDataDir);
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(envelope), { mode: 0o600 });
    await fs.rename(temporary, file);
  }

  /** Reads, changes and writes one profile's sign-ins, after every earlier update to it. */
  function update(profile: { key: string; userDataDir: string },
    change: (current: SavedLocalBrowserSession | null) => Promise<SavedLocalBrowserSession> | SavedLocalBrowserSession) {
    const previous = queues.get(profile.key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const updated = await change(await read(profile));
      await write(profile, updated);
      return updated;
    });
    queues.set(profile.key, next);
    void next.finally(() => { if (queues.get(profile.key) === next) queues.delete(profile.key); }).catch(() => undefined);
    return next;
  }

  return { read, update };
}

export type SavedSessionStore = ReturnType<typeof createSavedSessionStore>;
