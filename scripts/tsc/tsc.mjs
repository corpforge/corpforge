#!/usr/bin/env node
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { typecheckLayers } from "../../server/scripts/typecheck-layers.mjs";
import { EMIT_ONLY_VARIABLE, LOW_MEMORY_VARIABLE, runTsc } from "../run-tsc.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NOT_A_CHECK = new Set([
  "-h", "-?", "--help", "--all", "-v", "--version", "--init", "--showconfig", "--listfilesonly",
  "-b", "--build", "-w", "--watch", "--lsp", "--api", "--ignoreconfig",
  "--nocheck", "--composite", "--emitdeclarationonly",
]);
const IGNORED_OPTIONS = new Set(["-i", "--incremental", "--noemitonerror", "--tsbuildinfofile", "--outdir"]);
const REJECTED_OPTIONS = new Set([
  "-d", "--declaration", "--declarationmap", "--sourcemap", "--inlinesourcemap", "--inlinesources",
]);
const VALUE_OPTIONS = new Set(["--checkers", "--locale", "--target", "-t", "--module", "-m", "--lib", "--types", "--tsbuildinfofile", "--outdir"]);

function findConfig(project, cwd) {
  if (project !== undefined) {
    const target = path.resolve(cwd, project);
    if (!existsSync(target)) return undefined;
    const config = statSync(target).isDirectory() ? path.join(target, "tsconfig.json") : target;
    return existsSync(config) ? realpathSync.native(config) : undefined;
  }
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    const config = path.join(directory, "tsconfig.json");
    if (existsSync(config)) return realpathSync.native(config);
    if (directory === path.dirname(directory)) return undefined;
  }
}

export function planServerCheck(args, { cwd = process.cwd(), root = REPO_ROOT } = {}) {
  let project;
  let noEmit;
  let rejected;
  const forwarded = [];
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index].toLowerCase().replace(/^--?(?=\w{2})/, "--");
    const next = args[index + 1];
    if (NOT_A_CHECK.has(option)) return undefined;
    if (option === "-p" || option === "--project") {
      if (next === undefined) return undefined;
      project = next;
      index += 1;
    } else if (option === "--noemit") {
      noEmit = next?.toLowerCase() !== "false";
      if (/^(true|false)$/i.test(next ?? "")) index += 1;
    } else if (option.startsWith("-")) {
      if (VALUE_OPTIONS.has(option) && (next === undefined || next.startsWith("-"))) return undefined;
      const hasValue = VALUE_OPTIONS.has(option) || /^(true|false)$/i.test(next ?? "");
      if (REJECTED_OPTIONS.has(option)) rejected ??= args[index];
      else if (!IGNORED_OPTIONS.has(option)) forwarded.push(args[index], ...(hasValue ? [next] : []));
      if (hasValue) index += 1;
    } else {
      return undefined;
    }
  }

  const config = findConfig(project, cwd);
  if (config === undefined) return undefined;
  const serverRoot = path.join(realpathSync.native(root), "server");
  const matches = (file) => path.relative(path.join(serverRoot, file), config) === "";
  if ((noEmit !== false && matches("src/__tests__/tsconfig.json")) || (noEmit && matches("tsconfig.json"))) {
    return rejected === undefined ? { serverRoot, forwarded } : { rejected };
  }
  return undefined;
}

export function checkServer({ serverRoot, forwarded, rejected }, { env = process.env, run = runTsc, log = console.error } = {}) {
  if (rejected !== undefined) {
    log(`tsc: ${rejected} has no use in a server check, which emits no files. Remove it and run the command again.`);
    return 1;
  }
  log('tsc: checking the server in layers to limit memory. See "Typecheck memory" in doc/DEVELOPING.md.');
  const layerEnv = { ...env, [LOW_MEMORY_VARIABLE]: "1" };
  delete layerEnv[EMIT_ONLY_VARIABLE];
  return typecheckLayers({
    serverRoot,
    run: (args, options) => run([...args, ...forwarded], { ...options, env: layerEnv }),
    log,
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const plan = planServerCheck(process.argv.slice(2));
  if (plan) {
    process.exitCode = checkServer(plan);
  } else {
    await import(pathToFileURL(path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc")).href);
  }
}
