import { spawn } from "node:child_process";

const MAX_OUTPUT_CHARS = 1024 * 1024;

export function runLocalCommandProbe(command: string, args: string[], options: {
  timeoutMs: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const ownsGroup = process.platform !== "win32";
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: ownsGroup,
      windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    let stopped: Error | undefined;
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = new Error(`${command} ${reason}`);
      try {
        if (ownsGroup && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
    };
    const timer = setTimeout(() => stop("timed out"), options.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MAX_OUTPUT_CHARS) stop("returned too much output");
    });
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", code => {
      clearTimeout(timer);
      if (stopped) reject(stopped);
      else if (code === 0) resolve(output);
      else reject(new Error(`${command} exited with ${code ?? "a signal"}`));
    });
  });
}
