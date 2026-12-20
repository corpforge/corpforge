import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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

const signalFailedAttempt = ["sleep() { : > attempted; command sleep \"$@\"; }"];

const detectOverlap = [
  "if ! ( set -C; : > inside ) 2>/dev/null; then : > attempted; echo overlap; exit 0; fi",
  ": > entered",
  "tries=0",
  'while [ ! -e attempted ] && [ "$tries" -lt 100 ]; do tries=$((tries + 1)); command sleep 0.05; done',
  "if [ ! -e attempted ]; then echo uncontended; exit 0; fi",
  "command sleep 0.2",
  "rm -f inside",
  "echo exclusive",
];

const simulatedDeadPid = "424242";

function treatAsDead(pids: string[], onDeadCheck: string[] = []) {
  return [
    "kill() {",
    '  case "$*" in',
    `    ${pids.map((pid) => `"-0 ${pid}"`).join("|")}) ;;`,
    '    *) command kill "$@"; return ;;',
    "  esac",
    ...onDeadCheck.map((line) => `  ${line}`),
    "  return 1",
    "}",
  ];
}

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
    const script = lockedScript(detectOverlap, ['PATH="$PWD/bin:$PATH"', ...signalFailedAttempt]);
    const results = await Promise.all([runShell(root, script), runShell(root, script)]);
    expect(results.map((result) => [result.code, result.stdout])).toEqual([[0, "exclusive\n"], [0, "exclusive\n"]]);
    expect(await readdir(root)).not.toContain("lock");
  }, 20_000);

  it("admits one holder when two waiters find the same dead holder", async () => {
    const root = await fixtureRoot();
    await mkdir(path.join(root, "lock"));
    await writeFile(path.join(root, "lock", "pid"), `${simulatedDeadPid}\n`);
    const pauseAfterFirstLivenessCheck = (name: string, resumeWhen: string) => [
      ...signalFailedAttempt,
      "checked=0",
      ...treatAsDead([simulatedDeadPid], [
        'if [ "$checked" = 0 ]; then',
        "  checked=1",
        `  : > ${name}`,
        "  tries=0",
        `  while [ ! -e ${resumeWhen} ] && [ "$tries" -lt 100 ]; do tries=$((tries + 1)); command sleep 0.05; done`,
        "fi",
      ]),
    ];
    const results = await Promise.all([
      runShell(root, lockedScript(detectOverlap, pauseAfterFirstLivenessCheck("first-checked", "second-checked"))),
      runShell(root, lockedScript(detectOverlap, pauseAfterFirstLivenessCheck("second-checked", "entered"))),
    ]);
    expect(results.map((result) => [result.code, result.stdout])).toEqual([[0, "exclusive\n"], [0, "exclusive\n"]]);
    expect(await readdir(root)).not.toContain("lock");
  }, 20_000);

  it.each([
    { nextHolder: "releases the lock", criticalSection: ["echo entered"] },
    { nextHolder: "dies with the lock", criticalSection: ["echo entered", 'command kill -KILL "$$"'] },
  ])("recovers a reused dead PID after a takeover was cut short and the next holder $nextHolder", async ({ criticalSection }) => {
    const root = await fixtureRoot();
    const lockDir = path.join(root, "lock");
    const pidFile = path.join(lockDir, "pid");
    const failInsteadOfWaiting = ["sleep() { echo waited; exit 1; }"];
    await mkdir(lockDir);
    await writeFile(pidFile, `${simulatedDeadPid}\n`);

    const interrupted = await runShell(root, lockedScript(["echo entered"], [
      ...treatAsDead([simulatedDeadPid]),
      'rm() { command kill -KILL "$$"; }',
    ]));
    expect(interrupted.stdout).toBe("");
    const interruptedPid = (await readFile(pidFile, "utf8")).trim();
    expect(interruptedPid).not.toBe(simulatedDeadPid);
    expect(await readdir(lockDir)).toContain(`takeover.${simulatedDeadPid}`);

    const next = await runShell(root, lockedScript(criticalSection, [
      ...treatAsDead([interruptedPid]),
      ...failInsteadOfWaiting,
    ]));
    expect(next.stdout).toBe("entered\n");

    await mkdir(lockDir, { recursive: true });
    await writeFile(pidFile, `${simulatedDeadPid}\n`);
    const recovered = await runShell(root, lockedScript(["echo entered"], [
      ...treatAsDead([simulatedDeadPid]),
      ...failInsteadOfWaiting,
    ]));
    expect([recovered.code, recovered.stdout]).toEqual([0, "entered\n"]);
    expect(await readdir(root)).not.toContain("lock");
  });

  it("stops the script when a signal releases the lock", async () => {
    const root = await fixtureRoot();
    const result = await runShell(root, lockedScript(['command kill -TERM "$$"', "echo continued"]));
    expect(result.stdout).toBe("");
    expect(result.code).toBe(143);
    expect(await readdir(root)).not.toContain("lock");
  });
});
