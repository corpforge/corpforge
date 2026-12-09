#!/usr/bin/env node
// Renames the project to CorpForge in every tracked file: contents and paths.
//
// The old names are spelled in pieces here so this script never rewrites itself
// and stays reusable: run it again after merging a branch that still uses an
// old name, then commit the result.
//
//   node scripts/rename-to-corpforge.mjs [--dry-run]
//
// Rules, applied in order:
//   1. <org>/<repo> of an earlier repository     -> corpforge/corpforge
//   2. the first org/CLI name (old name + "ai")  -> corpforge, case kept
//   3. any old name in any letter case           -> corpforge, case kept
//      letter by letter (all names have nine letters, so columns stay aligned).
//      A standalone capitalized word is written CorpForge.
// The lucide-react icon that shares the first name stays as it is in code.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const OLD = "paper" + "clip";
const PREVIOUS = "crew" + "forge";
const NEW = "corpforge";
const NEW_REPO = `${NEW}/${NEW}`;
const OLD_ORG = OLD + "ai";
const ICON = OLD[0].toUpperCase() + OLD.slice(1);

const root = execFileSync("git", ["rev-parse", "--show-toplevel"]).toString().trim();
const self = relative(root, fileURLToPath(import.meta.url)).split("\\").join("/");
const dryRun = process.argv.includes("--dry-run");

const repoRe = new RegExp(`(?<![@\\w])(?:${OLD_ORG}/${OLD}|enrik-0/(?:${PREVIOUS}|clip${"clip"}))(?![\\w-])`, "g");
const orgRe = new RegExp(`${OLD_ORG}(?![a-z])`, "gi");
const nameRe = new RegExp(`${OLD}|${PREVIOUS}`, "gi");
const lucideImportRe = new RegExp(`import\\s*\\{[^}]*\\b${ICON}\\b[^}]*\\}\\s*from\\s*["']lucide-react["']`);
// Code positions of the icon identifier: JSX tags, import lists, values.
const iconRe = new RegExp(`(?<=(?:</?|[{,(:=?\\[]\\s*|\\breturn\\s+))${ICON}\\b(?![-.'"])`, "g");
const ICON_MARK = "\u0000ICON\u0000";

function keepCase(source, target) {
  let out = "";
  for (let i = 0; i < target.length; i++) {
    const c = source[i] ?? source[source.length - 1];
    out += c === c.toUpperCase() && c !== c.toLowerCase() ? target[i].toUpperCase() : target[i];
  }
  return out;
}

export function mapText(text) {
  if (!nameRe.test(text)) return text;
  nameRe.lastIndex = 0;
  let protectedIcon = false;
  if (lucideImportRe.test(text)) {
    text = text.replace(iconRe, ICON_MARK);
    protectedIcon = true;
  }
  text = text
    .replace(repoRe, NEW_REPO)
    .replace(orgRe, (m) => keepCase(m.slice(0, OLD.length), NEW))
    .replace(nameRe, (m, offset, whole) => {
      const mapped = keepCase(m, NEW);
      // Only a standalone word gets the brand spelling. Inside an identifier a
      // second capital would split it (serde would read "corp-forge").
      const around = (whole[offset - 1] ?? " ") + (whole[offset + m.length] ?? " ");
      return mapped === "Corpforge" && !/[A-Za-z0-9_-]/.test(around) ? "CorpForge" : mapped;
    });
  if (protectedIcon) text = text.split(ICON_MARK).join(ICON);
  return text;
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function git(args, input) {
  return execFileSync("git", args, { cwd: root, input, maxBuffer: 1 << 30 }).toString();
}

const entries = git(["ls-files", "-s", "-z"])
  .split("\0")
  .filter(Boolean)
  .map((line) => {
    const [meta, path] = line.split("\t");
    const [mode, , stage] = meta.split(" ");
    return { mode, path, stage };
  })
  .filter((e) => e.stage === "0");

const known = new Set(entries.map((e) => e.path.toLowerCase()));
let contentChanges = 0;
let moves = 0;
const symlinks = [];
const executables = [];
const removedDirs = new Set();
const movedTo = [];

for (const { mode, path } of entries) {
  if (path === self) continue;
  const abs = join(root, path);
  if (!existsSync(abs)) continue;
  const newPath = mapText(path);
  const moved = newPath !== path;
  if (moved && known.has(newPath.toLowerCase())) {
    throw new Error(`Target already tracked: ${newPath} (from ${path})`);
  }
  const buf = readFileSync(abs);
  let out = buf;
  if (!isBinary(buf)) {
    // latin1 round-trips every byte, and both names are ASCII.
    const before = buf.toString("latin1");
    const after = mapText(before);
    if (after !== before) {
      out = Buffer.from(after, "latin1");
      contentChanges++;
    }
  }
  if (mode === "120000") symlinks.push({ path, newPath, target: out.toString("latin1") });
  if (moved && mode === "100755") executables.push(newPath);
  if (dryRun) {
    if (moved) moves++;
    continue;
  }
  if (moved) {
    mkdirSync(dirname(join(root, newPath)), { recursive: true });
    writeFileSync(join(root, newPath), out);
    unlinkSync(abs);
    removedDirs.add(dirname(abs));
    if (mode !== "120000") movedTo.push(newPath);
    moves++;
  } else if (out !== buf) {
    writeFileSync(abs, out);
  }
}

function pruneEmpty(dir) {
  const top = resolve(root);
  while (resolve(dir) !== top && existsSync(dir) && readdirSync(dir).length === 0) {
    rmdirSync(dir);
    dir = dirname(dir);
  }
}

if (!dryRun) {
  for (const dir of [...removedDirs].sort((a, b) => b.length - a.length)) pruneEmpty(dir);
  git(["add", "-A"]);
  // Some tracked files live under ignored folders: add their new paths by force.
  if (movedTo.length) {
    git(["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], movedTo.join("\0"));
  }
  // Paths created by the move lose their index mode on checkouts without
  // symlink or file-mode support: restore both.
  for (const { path, newPath, target } of symlinks) {
    const sha = git(["hash-object", "-w", "--stdin"], target).trim();
    if (newPath !== path) git(["rm", "-q", "--cached", "--ignore-unmatch", path]);
    git(["update-index", "--add", "--cacheinfo", `120000,${sha},${newPath}`]);
  }
  for (const path of executables) git(["update-index", "--chmod=+x", path]);
}

console.log(`${dryRun ? "[dry-run] " : ""}files with new content: ${contentChanges}, paths moved: ${moves}`);
