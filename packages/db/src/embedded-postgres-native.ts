import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const EXECUTABLE_BIN_PERMISSIONS = 0o555;
const EXECUTABLE_BIN_NAMES = ["initdb", "postgres"] as const;

function resolveNativePackageName(): string | null {
  if (process.platform === "linux") {
    switch (process.arch) {
      case "arm64":
        return "linux-arm64";
      case "arm":
        return "linux-arm";
      case "ia32":
        return "linux-ia32";
      case "ppc64":
        return "linux-ppc64";
      case "x64":
        return "linux-x64";
      default:
        return null;
    }
  }

  if (process.platform === "darwin") {
    switch (process.arch) {
      case "arm64":
        return "darwin-arm64";
      case "x64":
        return "darwin-x64";
      default:
        return null;
    }
  }

  return null;
}

async function pathExists(value: string): Promise<boolean> {
  try {
    await fs.stat(value);
    return true;
  } catch {
    return false;
  }
}

async function resolveEmbeddedPostgresPackageRoot(root?: string): Promise<string | null> {
  try {
    const entry = root
      ? require.resolve("embedded-postgres", { paths: [path.join(root, "packages", "db"), root] })
      : require.resolve("embedded-postgres");
    if (root) {
      const realRoot = await fs.realpath(root);
      const realEntry = await fs.realpath(entry);
      const relative = path.relative(realRoot, realEntry);
      if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
    }
    return path.dirname(path.dirname(entry));
  } catch {
    return null;
  }
}

function prependPathEnv(name: string, value: string): void {
  const current = process.env[name] ?? "";
  const parts = current.split(path.delimiter).filter(Boolean);
  if (parts.includes(value)) return;
  process.env[name] = [value, ...parts].join(path.delimiter);
}

export async function ensureLinuxSharedLibraryAliases(libDir: string): Promise<string[]> {
  const entries = await fs.readdir(libDir, { withFileTypes: true });
  const created: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(/^(lib.+\.so\.\d+)\.\d+(?:\.\d+)?$/);
    if (!match) continue;

    const aliasName = match[1];
    const aliasPath = path.join(libDir, aliasName);
    try {
      await fs.symlink(entry.name, aliasPath);
      created.push(aliasPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }

  return created;
}

async function ensureExecutableBinaryPermissions(binDir: string): Promise<void> {
  for (const name of EXECUTABLE_BIN_NAMES) {
    const binaryPath = path.join(binDir, name);
    try {
      const stat = await fs.stat(binaryPath);
      if (!stat.isFile()) continue;
      if ((stat.mode & EXECUTABLE_BIN_PERMISSIONS) !== EXECUTABLE_BIN_PERMISSIONS) {
        await fs.chmod(binaryPath, stat.mode | EXECUTABLE_BIN_PERMISSIONS);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

async function resolveNativePackageRoot(root?: string): Promise<string | null> {
  const nativePackageName = resolveNativePackageName();
  const packageRoot = await resolveEmbeddedPostgresPackageRoot(root);
  if (!nativePackageName || !packageRoot) return null;

  const nativeRoot = path.resolve(packageRoot, "..", "@embedded-postgres", nativePackageName);
  return (await pathExists(nativeRoot)) ? nativeRoot : null;
}

export async function prepareEmbeddedPostgresInstallation(root?: string): Promise<string | null> {
  const nativeRoot = await resolveNativePackageRoot(root);
  if (!nativeRoot) return null;

  await ensureExecutableBinaryPermissions(path.join(nativeRoot, "native", "bin"));

  if (process.platform !== "linux") return null;

  const libDir = path.join(nativeRoot, "native", "lib");
  if (!(await pathExists(libDir))) return null;

  await ensureLinuxSharedLibraryAliases(libDir);
  return libDir;
}

export async function prepareEmbeddedPostgresNativeRuntime(): Promise<void> {
  const libDir = await prepareEmbeddedPostgresInstallation();
  if (libDir) prependPathEnv("LD_LIBRARY_PATH", libDir);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function requestFastShutdown(dataDir: string, pid: number): Promise<boolean> {
  if (process.platform !== "win32") {
    try {
      process.kill(pid, "SIGINT");
      return true;
    } catch {
      return false;
    }
  }
  const packageRoot = await resolveEmbeddedPostgresPackageRoot();
  if (!packageRoot) return false;
  const pgCtl = path.resolve(packageRoot, "..", "@embedded-postgres", "windows-x64", "native", "bin", "pg_ctl.exe");
  return new Promise((resolve) => {
    const control = spawn(pgCtl, ["stop", "-D", dataDir, "-m", "fast", "-W"], { stdio: "ignore", windowsHide: true });
    control.once("error", () => resolve(false));
    control.once("exit", (code) => resolve(code === 0));
  });
}

export async function stopEmbeddedPostgresProcess(input: {
  dataDir: string;
  pid: number;
  timeoutMs?: number;
}): Promise<boolean> {
  if (!(await requestFastShutdown(input.dataDir, input.pid))) return !isAlive(input.pid);
  const deadline = Date.now() + (input.timeoutMs ?? 60_000);
  while (isAlive(input.pid)) {
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
  return true;
}
