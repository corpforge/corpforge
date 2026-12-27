import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkServer, planServerCheck } from "../../scripts/tsc/tsc.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let root;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "tsc-command-")));
  for (const directory of ["server/src/__tests__", "server/src/services", "ui"]) {
    mkdirSync(path.join(root, directory), { recursive: true });
  }
  for (const project of [".", "server", "server/src/__tests__", "ui"]) {
    writeFileSync(path.join(root, project, "tsconfig.json"), "{}");
  }
  writeFileSync(path.join(root, "server/src/a.ts"), "export const a = 1;\n");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const plan = (directory, ...args) => planServerCheck(args, { cwd: path.join(root, directory), root });

describe("planServerCheck", () => {
  it.each([
    ["server", ["--noEmit"]],
    ["server", ["--noEmit", "-p", "."]],
    ["server", ["-p", "tsconfig.json", "--noEmit", "true"]],
    ["server", ["--NOEMIT", "--project", "."]],
    ["server", ["-noEmit"]],
    ["server/src/services", ["--noEmit"]],
    [".", ["--noEmit", "-p", "server"]],
    [".", ["-p", "server/tsconfig.json", "--noEmit"]],
    ["server/src/__tests__", []],
    ["server", ["-p", "src/__tests__"]],
  ])("checks the server in layers from %s with %j", (directory, args) => {
    expect(plan(directory, ...args)).toEqual({ serverRoot: path.join(root, "server"), forwarded: [] });
  });

  it("forwards the other options to each layer", () => {
    expect(plan("server", "--noEmit", "--pretty", "false", "--checkers", "2", "--extendedDiagnostics").forwarded).toEqual([
      "--pretty", "false", "--checkers", "2", "--extendedDiagnostics",
    ]);
  });

  it.each([
    ["--incremental", "false"],
    ["-i", "false"],
    ["--incremental"],
    ["--noEmitOnError"],
    ["--tsBuildInfoFile", "cache.tsbuildinfo"],
    ["--outDir", "out"],
  ])("drops the output option %s %s, which conflicts with the layers", (...options) => {
    expect(plan("server", "--noEmit", ...options, "--pretty", "false")?.forwarded).toEqual(["--pretty", "false"]);
  });

  it.each([
    ["server", ["--noEmit", "--declaration", "false"]],
    ["server", ["--noEmit", "-d", "false"]],
    ["server", ["-p", "src/__tests__", "--declarationMap"]],
    ["server", ["--noEmit", "--sourceMap", "--inlineSourceMap"]],
    ["server", ["--noEmit", "--inlineSourceMap"]],
    ["server", ["--noEmit", "--inlineSources"]],
  ])("rejects the declaration and source map options from %s with %j", (directory, args) => {
    const rejected = plan(directory, ...args);
    let runs = 0;
    const messages = [];
    const status = checkServer(rejected, { log: (message) => messages.push(message), run: () => { runs += 1; return { status: 0, signal: null }; } });
    expect(status).toBe(1);
    expect(runs).toBe(0);
    expect(messages.join()).toContain(args.find((arg) => /^(-d|--(declaration|source|inline))/.test(arg)));
  });

  it.each([
    ["server", []],
    ["server", ["--noEmit", "--outDir"]],
    ["server", ["--noEmit", "--tsBuildInfoFile"]],
    ["server", ["--noEmit", "--outDir", "--pretty"]],
    ["ui", ["--noEmit", "--declaration", "false"]],
    ["server", ["-p", "src/__tests__", "--noEmit", "false"]],
    ["server/src/__tests__", ["--noEmit", "false"]],
    ["server", ["--noEmit", "-?"]],
    ["server", ["--noEmit", "--noCheck"]],
    ["server", ["--noEmit", "--composite"]],
    ["server", ["--noEmit", "--emitDeclarationOnly"]],
    ["server", ["-p", "."]],
    ["server", ["--noEmit", "false"]],
    ["server", ["--version"]],
    ["server", ["--noEmit", "--showConfig"]],
    ["server", ["--noEmit", "--listFilesOnly"]],
    ["server", ["--noEmit", "--watch"]],
    ["server", ["--noEmit", "src/a.ts"]],
    ["server", ["-b"]],
    ["server", ["--noEmit", "-p", "missing"]],
    ["server", ["--noEmit", "-p", "../ui"]],
    ["ui", ["--noEmit"]],
    [".", ["--noEmit"]],
  ])("leaves tsc unchanged from %s with %j", (directory, args) => {
    expect(plan(directory, ...args)).toBeUndefined();
  });
});

describe("checkServer", () => {
  it("runs each layer on one thread and returns the failure status", () => {
    const calls = [];
    const status = checkServer(
      { serverRoot: path.join(root, "server"), forwarded: ["--pretty", "false"] },
      {
        env: { CORPFORGE_TSC_EMIT_ONLY: "1" },
        log: () => {},
        run: (args, { cwd, env }) => {
          calls.push([args.slice(2), cwd, env]);
          return { status: 2, signal: null };
        },
      },
    );

    expect(status).toBe(2);
    expect(calls).toEqual([[["--pretty", "false"], path.join(root, "server"), { CORPFORGE_TYPECHECK_LOW_MEMORY: "1" }]]);
  });
});

describe("installed command", () => {
  it.each(["package.json", "server/package.json"])("is linked by %s", (manifest) => {
    const directory = path.dirname(path.join(repoRoot, manifest));
    const specifier = JSON.parse(readFileSync(path.join(repoRoot, manifest), "utf8")).devDependencies.tsc;
    expect(path.resolve(directory, specifier.replace(/^link:/, ""))).toBe(path.join(repoRoot, "scripts", "tsc"));
  });

  it.each([".", "server"])("answers npx tsc in %s", (directory) => {
    const command = path.join(repoRoot, directory, "node_modules", ".bin", "tsc");
    const contents = readFileSync(command, "utf8");
    expect(contents).toContain("tsc.mjs");
  });

  it("runs the real compiler for other commands", () => {
    const { version } = JSON.parse(readFileSync(path.join(repoRoot, "node_modules/typescript/package.json"), "utf8"));
    const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts/tsc/tsc.mjs"), "--version"], { encoding: "utf8" });
    expect(result.stdout.trim()).toBe(`Version ${version}`);
    expect(result.status).toBe(0);
  });
});
