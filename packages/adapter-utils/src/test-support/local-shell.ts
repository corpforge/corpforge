import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";

// Some tests stand in for a remote Linux host: they run the `sh` and `bash`
// scripts that CorpForge would send there on this machine instead. Windows has
// no /bin/sh, so use the shells that ship with Git for Windows. The wrappers in
// <git>/bin also put the POSIX tools (base64, tar, mv) on PATH.
let gitBin: string | null = null;

function windowsGitBin(): string {
  // `git --exec-path` is <root>/mingw64/libexec/git-core.
  gitBin ??= path.resolve(
    execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
    "..",
    "..",
    "..",
    "bin",
  );
  return gitBin;
}

// Windows limits a command line to 32767 characters, and the Git shell wrapper
// fails a little below that. A remote Linux host has no such limit.
const WINDOWS_MAX_SCRIPT_ARG = 8_000;

/** The command, arguments and stdin that run a "remote" shell call on this machine. */
export function localShellInvocation(input: { command: string; args?: string[]; stdin?: string }) {
  const command = localShellCommand(input.command);
  const args = input.args ?? [];
  const [flag, script] = args;
  const tooLong =
    process.platform === "win32" &&
    command !== input.command &&
    (flag === "-c" || flag === "-lc") &&
    (script?.length ?? 0) > WINDOWS_MAX_SCRIPT_ARG &&
    input.stdin === undefined;
  if (!tooLong) return { command, args, stdin: input.stdin };
  return { command, args: [...(flag === "-lc" ? ["-l"] : []), "-s"], stdin: `${script}\n` };
}

/**
 * A local directory used as a path on the "remote" host. Remote paths are POSIX,
 * so CorpForge splits them on "/". Windows accepts the forward slashes too.
 */
export function asRemotePath(...segments: string[]): string {
  return path.join(...segments).replaceAll("\\", "/");
}

// GNU tar reads "C:/dir" as "host C, path /dir" unless it is told otherwise.
export const localShellEnv: Record<string, string> =
  process.platform === "win32" ? { TAR_OPTIONS: "--force-local" } : {};

export function localShellCommand(command: string): string {
  const name = path.posix.basename(command);
  if (command !== name && command !== `/bin/${name}`) return command;
  if (name !== "sh" && name !== "bash") return command;
  return process.platform === "win32" ? path.join(windowsGitBin(), `${name}.exe`) : `/bin/${name}`;
}

/**
 * The command and arguments that start a command of the "remote" host on this
 * machine. The remote host starts `#!/bin/sh` scripts and finds bare names on
 * its PATH. Windows can do neither, so there the Git shell starts the command.
 */
export function localRemoteCommand(command: string, args: string[] = []): { command: string; args: string[] } {
  if (process.platform !== "win32") return { command, args };
  if (localShellCommand(command) !== command) {
    const invocation = localShellInvocation({ command, args });
    if (invocation.stdin === undefined) return { command: invocation.command, args: invocation.args };
  }
  return { command: localShellCommand("bash"), args: ["-c", 'exec "$0" "$@"', command, ...args] };
}

/**
 * Write a fake command line tool from a `sh` script and return the command to
 * start it. Windows cannot start a script by its `#!` line, so there the
 * command is a .cmd file that runs the script with the Git shell.
 */
export async function writeShellScriptCommand(scriptPath: string, script: string): Promise<string> {
  await writeFile(scriptPath, script, { mode: 0o755 });
  if (process.platform !== "win32") return scriptPath;
  const commandPath = `${scriptPath.replace(/\.sh$/, "")}.cmd`;
  await writeFile(commandPath, `@"${localShellCommand("sh")}" "${scriptPath}" %*\r\n`);
  return commandPath;
}
