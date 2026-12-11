import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LocalBrowserCookie, LocalBrowserStorageState } from "../services/connectors/local-browser/launcher.js";
import {
  applyStateChanges, createSavedSessionStore, rotatingSitesIn, siteForHost, stateChanges,
} from "../services/connectors/local-browser/saved-session.js";

const cookie = (name: string, value: string, extra: Partial<LocalBrowserCookie> = {}): LocalBrowserCookie => ({
  name, value, domain: "bank.test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax", ...extra,
});
const state = (cookies: LocalBrowserCookie[], storage: Record<string, Record<string, string>> = {}): LocalBrowserStorageState => ({
  cookies,
  origins: Object.entries(storage).map(([origin, items]) => ({ origin, localStorage: Object.entries(items).map(([name, value]) => ({ name, value })) })),
});

describe("Local Browser saved sign-ins", () => {
  it("writes back only what one browser changed, removals included", () => {
    const base = state([cookie("sid", "1"), cookie("old", "x", { httpOnly: false })], { "https://app.test": { a: "1", gone: "y" } });
    const current = state([cookie("sid", "1"), cookie("new", "n", { httpOnly: false })], { "https://app.test": { a: "2" } });
    const changes = stateChanges(base, current);
    // Another browser signed in again meanwhile; this browser did not touch sid.
    const stored = state([cookie("sid", "2"), cookie("old", "x", { httpOnly: false })], { "https://app.test": { a: "1", gone: "y", other: "z" } });
    expect(applyStateChanges(stored, changes)).toEqual(state(
      [cookie("sid", "2"), cookie("new", "n", { httpOnly: false })], { "https://app.test": { a: "2", other: "z" } }));
  });

  it("treats a changed sign-in cookie as a rotation, but not a new one or a script cookie", () => {
    const base = state([cookie("sid", "1", { domain: ".bank.test" }), cookie("pref", "a", { httpOnly: false, domain: "news.test" })]);
    expect(rotatingSitesIn(base, state([cookie("sid", "1", { domain: ".bank.test" }), cookie("pref", "b", { httpOnly: false, domain: "news.test" }),
      cookie("csrf", "c", { domain: "shop.test" })]))).toEqual([]);
    expect(rotatingSitesIn(base, state([cookie("sid", "2", { domain: ".bank.test" })]))).toEqual(["bank.test"]);
  });

  it("matches a host to the most specific listed site", () => {
    expect(siteForHost("login.bank.test", ["bank.test", "login.bank.test"])).toBe("login.bank.test");
    expect(siteForHost("WWW.Bank.Test.", ["bank.test"])).toBe("bank.test");
    expect(siteForHost("notbank.test", ["bank.test"])).toBeNull();
  });

  describe("encrypted store", () => {
    let directory = "";
    afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

    it("keeps sign-ins encrypted, bound to the connection, and readable only with the same key", async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), "local-browser-store-"));
      const profile = { key: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", userDataDir: directory };
      const store = createSavedSessionStore({ key: () => Buffer.alloc(32, 1) });
      await store.update(profile, () => ({ state: state([cookie("sid", "very-secret")]), rotatingSites: ["bank.test"] }));
      expect(await readFile(path.join(directory, "corpforge-session.enc"), "utf8")).not.toContain("very-secret");
      expect(await store.read(profile)).toEqual({ state: state([cookie("sid", "very-secret")]), rotatingSites: ["bank.test"] });

      await expect(createSavedSessionStore({ key: () => Buffer.alloc(32, 2) }).read(profile))
        .rejects.toMatchObject({ code: "local_browser_session_unreadable" });
      await expect(store.read({ ...profile, key: "1b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10" }))
        .rejects.toMatchObject({ code: "local_browser_session_unreadable" });
      expect(await store.read({ ...profile, userDataDir: path.join(directory, "missing") })).toBeNull();
    });

    it("applies concurrent updates to one profile one after another", async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), "local-browser-store-"));
      const profile = { key: "0b8f4c7e-6f1e-4c55-9c39-2d2f0b1f9a10", userDataDir: directory };
      const store = createSavedSessionStore({ key: () => Buffer.alloc(32, 1) });
      await Promise.all(Array.from({ length: 10 }, (_, index) => store.update(profile, async current => {
        await new Promise(resolve => setTimeout(resolve, 5));
        const cookies = current?.state.cookies ?? [];
        return { state: state([...cookies, cookie(`c${index}`, String(index))]), rotatingSites: [] };
      })));
      expect((await store.read(profile))?.state.cookies.map(entry => entry.name).sort()).toEqual(
        Array.from({ length: 10 }, (_, index) => `c${index}`).sort());
    });
  });
});
