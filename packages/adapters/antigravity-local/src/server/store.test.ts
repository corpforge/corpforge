import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareAntigravityStore } from "./store.js";

const TOKEN = "antigravity-oauth-token-unified";
const MARKER = "antigravity-oauth-token-unified-session";

let home = "";
let userStore = "";
let ownStore = "";
let canLink = true;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "corpforge-antigravity-store-"));
  userStore = path.join(home, ".gemini", "antigravity-cli");
  ownStore = path.join(home, ".gemini", "corpforge-antigravity");
  await fs.mkdir(userStore, { recursive: true });
  canLink = await fs.symlink(path.join(home, "target"), path.join(home, "probe"), "file").then(() => true, () => false);
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

const prepare = () => prepareAntigravityStore({ HOME: home, USERPROFILE: home });

describe("antigravity conversation store sign-in", () => {
  it("links the user's session files, so nobody signs in again", async (ctx) => {
    if (!canLink) return ctx.skip();
    await fs.writeFile(path.join(userStore, TOKEN), "first");
    await fs.writeFile(path.join(userStore, MARKER), "");
    expect((await prepare()).sessionLinkError).toBeNull();
    await fs.writeFile(path.join(userStore, TOKEN), "refreshed");

    expect((await fs.lstat(path.join(ownStore, TOKEN))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(ownStore, TOKEN), "utf8")).toBe("refreshed");
    expect(await fs.readFile(path.join(ownStore, MARKER), "utf8")).toBe("");
  });

  it("replaces a session file that agy wrote over the link", async (ctx) => {
    if (!canLink) return ctx.skip();
    await fs.writeFile(path.join(userStore, TOKEN), "current account");
    await fs.mkdir(ownStore, { recursive: true });
    await fs.writeFile(path.join(ownStore, TOKEN), "old account");
    await Promise.all([prepare(), prepare()]);
    expect(await fs.readFile(path.join(ownStore, TOKEN), "utf8")).toBe("current account");
    expect(await fs.readdir(ownStore)).toEqual([TOKEN]);
  });

  it("returns the error when it cannot link the session", async () => {
    await fs.writeFile(path.join(userStore, TOKEN), "");
    vi.spyOn(fs, "symlink").mockRejectedValueOnce(new Error("EPERM: operation not permitted"));
    expect((await prepare()).sessionLinkError).toContain("EPERM");
    expect(await fs.readdir(ownStore)).toEqual([]);
  });

  it("returns the error when it cannot create its store", async () => {
    await fs.writeFile(path.join(userStore, TOKEN), "");
    await fs.writeFile(ownStore, "");
    expect((await prepare()).sessionLinkError).not.toBeNull();
  });

  it("drops the session when the user signs out and keeps the conversations", async () => {
    await fs.mkdir(path.join(ownStore, "conversations"), { recursive: true });
    await fs.writeFile(path.join(ownStore, TOKEN), "old account");
    await prepare();
    expect(await fs.readdir(ownStore)).toEqual(["conversations"]);
  });
});
