import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRemotePidLockAcquireScript, buildRemotePidLockCleanupScript } from "./remote-pid-lock.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixtureRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "corpforge-pid-lock-"));
  roots.push(root);
  return root;
}

function runShell(root: string, script: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("sh", ["-c", script], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function lockedScript(criticalSection: string[], setup: string[] = []) {
  return [
    "set -eu",
    ...setup,
    "lock_dir=./lock",
    ...buildRemotePidLockAcquireScript('"$lock_dir"', "Timed out acquiring test lock."),
    ...buildRemotePidLockCleanupScript('"$lock_dir"', []),
    ...criticalSection,
  ].join("\n");
}

const detectOverlap = [
  "if ! ( set -C; : > inside ) 2>/dev/null; then echo overlap; exit 0; fi",
  ": > entered",
  "sleep 0.5",
  "rm -f inside",
  "echo exclusive",
];

describe("remote pid lock", () => {
  it("admits one holder when mkdir reports success for a directory another process just created", async () => {
    const root = await fixtureRoot();
    await mkdir(path.join(root, "bin"));
    await writeFile(path.join(root, "bin", "mkdir"), [
      "#!/bin/sh",
      'PATH="${PATH#*:}"',
      'if [ "$1" = "-p" ]; then exec mkdir "$@"; fi',
      'if [ -e "$1" ]; then exit 1; fi',
      ': > "arrived.$$"',
      "tries=0",
      'while [ "$(ls -d arrived.* | wc -l)" -lt 2 ] && [ "$tries" -lt 100 ]; do tries=$((tries + 1)); sleep 0.05; done',
      'mkdir "$1" 2>/dev/null || [ -d "$1" ]',
      "",
    ].join("\n"), { mode: 0o700 });
    const script = lockedScript(detectOverlap, ['PATH="$PWD/bin:$PATH"']);
    const results = await Promise.all([runShell(root, script), runShell(root, script)]);
    expect(results.map((result) => [result.code, result.stdout])).toEqual([[0, "exclusive\n"], [0, "exclusive\n"]]);
    expect(await readdir(root)).not.toContain("lock");
  }, 20_000);

  it("admits one holder when two waiters find the same dead holder", async () => {
    const root = await fixtureRoot();
    const deadPid = (await runShell(root, 'echo "$$"')).stdout;
    await mkdir(path.join(root, "lock"));
    await writeFile(path.join(root, "lock", "pid"), deadPid);
    const pauseAfterFirstLivenessCheck = (name: string, resumeWhen: string) => [
      "checked=0",
      "kill() {",
      '  if command kill "$@" 2>/dev/null; then return 0; fi',
      '  if [ "$checked" = 0 ]; then',
      "    checked=1",
      `    : > ${name}`,
      "    tries=0",
      `    while [ ! -e ${resumeWhen} ] && [ "$tries" -lt 100 ]; do tries=$((tries + 1)); sleep 0.05; done`,
      "  fi",
      "  return 1",
      "}",
    ];
    const results = await Promise.all([
      runShell(root, lockedScript(detectOverlap, pauseAfterFirstLivenessCheck("first-checked", "second-checked"))),
      runShell(root, lockedScript(detectOverlap, pauseAfterFirstLivenessCheck("second-checked", "entered"))),
    ]);
    expect(results.map((result) => [result.code, result.stdout])).toEqual([[0, "exclusive\n"], [0, "exclusive\n"]]);
    expect(await readdir(root)).not.toContain("lock");
  }, 20_000);

  it("stops the script when a signal releases the lock", async () => {
    const root = await fixtureRoot();
    const result = await runShell(root, lockedScript(['command kill -TERM "$$"', "echo continued"]));
    expect(result.stdout).toBe("");
    expect(result.code).toBe(143);
    expect(await readdir(root)).not.toContain("lock");
  });
});
