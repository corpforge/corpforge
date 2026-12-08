#!/usr/bin/env node
// Run after scripts/rename-to-crewforge.mjs has been committed. Every pinned
// SHA-256 (hex or base64) of a tracked file that the rename commit changed is
// replaced by the digest of the renamed file. Review the result: a pin of a
// third-party artifact must not change.
//
//   node scripts/repin-renamed-digests.mjs <renameCommit> [--write] [excludedPathPrefix...]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [commit, ...rest] = process.argv.slice(2);
const write = rest.includes("--write");
const excludes = rest.filter((a) => a !== "--write");
const git = (args, opts = {}) => execFileSync("git", args, { maxBuffer: 1 << 30, ...opts });

// name-status with renames: old path -> new path
const lines = git(["diff", "--name-status", "-M", "-z", `${commit}^`, commit]).toString().split("\0").filter(Boolean);
const pairs = [];
for (let i = 0; i < lines.length; ) {
  const st = lines[i++];
  if (st.startsWith("R")) pairs.push([lines[i++], lines[i++]]);
  else if (st === "M") { const p = lines[i++]; pairs.push([p, p]); }
  else i++;
}
const sha = (b) => createHash("sha256").update(b).digest();
const map = new Map();
for (const [oldPath, newPath] of pairs) {
  const before = git(["show", `${commit}^:${oldPath}`]);
  if (!existsSync(newPath)) continue;
  const after = readFileSync(newPath);
  const a = sha(before), b = sha(after);
  if (a.equals(b)) continue;
  map.set(a.toString("hex"), b.toString("hex"));
  map.set(a.toString("base64"), b.toString("base64"));
}
console.error(`digest pairs: ${map.size / 2}`);
const re = new RegExp([...map.keys()].map((k) => k.replace(/[+/=]/g, "\\$&")).join("|"), "g");
const files = git(["ls-files", "-z"]).toString().split("\0").filter(Boolean)
  .filter((f) => !excludes.some((e) => f.startsWith(e)));
let total = 0;
for (const f of files) {
  if (!existsSync(f)) continue;
  const buf = readFileSync(f);
  if (buf.includes(0)) continue;
  const text = buf.toString("latin1");
  let n = 0;
  const out = text.replace(re, (m) => { n++; return map.get(m); });
  if (n) {
    total += n;
    console.log(`${n}\t${f}`);
    if (write) writeFileSync(f, Buffer.from(out, "latin1"));
  }
}
console.error(`${write ? "replaced" : "would replace"} ${total}`);
