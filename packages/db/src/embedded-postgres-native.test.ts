import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureLinuxSharedLibraryAliases,
  prepareEmbeddedPostgresInstallation,
  prepareEmbeddedPostgresNativeRuntime,
} from "./embedded-postgres-native.js";

const require = createRequire(import.meta.url);

describe("embedded Postgres native runtime", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const tempDir of tempDirs.splice(0)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32")("creates soname aliases for bundled patch-level shared libraries", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "corpforge-embedded-pg-libs-"));
    tempDirs.push(tempDir);
    fs.writeFileSync(path.join(tempDir, "libicuuc.so.60.2"), "");
    fs.writeFileSync(path.join(tempDir, "libicui18n.so.60.2"), "");
    fs.writeFileSync(path.join(tempDir, "README.md"), "");

    const created = await ensureLinuxSharedLibraryAliases(tempDir);

    expect(created.map((file) => path.basename(file)).sort()).toEqual([
      "libicui18n.so.60",
      "libicuuc.so.60",
    ]);
    expect(fs.readlinkSync(path.join(tempDir, "libicuuc.so.60"))).toBe("libicuuc.so.60.2");
  });

  it.runIf(process.platform !== "win32")("is idempotent when aliases already exist", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "corpforge-embedded-pg-libs-"));
    tempDirs.push(tempDir);
    fs.writeFileSync(path.join(tempDir, "libicuuc.so.60.2"), "");

    await ensureLinuxSharedLibraryAliases(tempDir);
    const second = await ensureLinuxSharedLibraryAliases(tempDir);

    expect(second).toEqual([]);
    expect(fs.readlinkSync(path.join(tempDir, "libicuuc.so.60"))).toBe("libicuuc.so.60.2");
  });

  it("keeps the child process API untouched while preparing the runtime", async () => {
    const originalSpawn = childProcess.spawn;

    await prepareEmbeddedPostgresNativeRuntime();

    expect(childProcess.spawn).toBe(originalSpawn);
  });

  it.runIf(process.platform === "linux")("prepares the installation once without changing the environment", async () => {
    const originalLibraryPath = process.env.LD_LIBRARY_PATH;

    try {
      const libDir = await prepareEmbeddedPostgresInstallation();

      expect(process.env.LD_LIBRARY_PATH).toBe(originalLibraryPath);
      expect(libDir).not.toBeNull();
      const prepared = fs.readdirSync(libDir!).sort();
      expect(prepared).toEqual(expect.arrayContaining(["libcrypto.so.1", "libssl.so.1"]));
      await prepareEmbeddedPostgresNativeRuntime();
      expect(fs.readdirSync(libDir!).sort()).toEqual(prepared);
    } finally {
      if (originalLibraryPath === undefined) {
        delete process.env.LD_LIBRARY_PATH;
      } else {
        process.env.LD_LIBRARY_PATH = originalLibraryPath;
      }
    }
  });

  it.runIf(process.platform !== "win32")("prepares a scoped root without touching the environment", async () => {
    const originalLibraryPath = process.env.LD_LIBRARY_PATH;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "corpforge-embedded-pg-root-"));
    tempDirs.push(tempRoot);

    const nativePackage = `${process.platform}-${process.arch}`;
    const pkgDir = path.join(tempRoot, "node_modules", "embedded-postgres", "dist");
    const binDir = path.join(tempRoot, "node_modules", "@embedded-postgres", nativePackage, "native", "bin");
    const libDir = path.join(tempRoot, "node_modules", "@embedded-postgres", nativePackage, "native", "lib");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(tempRoot, "node_modules", "embedded-postgres", "package.json"),
      '{"name":"embedded-postgres","version":"1.0.0","type":"module","exports":"./dist/index.js"}',
    );
    fs.writeFileSync(path.join(pkgDir, "index.js"), "export default class {}\n");
    fs.writeFileSync(path.join(binDir, "initdb"), "binary", { mode: 0o644 });
    fs.writeFileSync(path.join(binDir, "postgres"), "binary", { mode: 0o644 });
    fs.writeFileSync(path.join(libDir, "libssl.so.1.1"), "library");

    const preparedLibDir = await prepareEmbeddedPostgresInstallation(tempRoot);

    expect(process.env.LD_LIBRARY_PATH).toBe(originalLibraryPath);
    expect(fs.statSync(path.join(binDir, "initdb")).mode & 0o555).toBe(0o555);
    expect(fs.statSync(path.join(binDir, "postgres")).mode & 0o555).toBe(0o555);
    if (process.platform === "linux") {
      expect(preparedLibDir).toBe(fs.realpathSync(libDir));
      expect(fs.readlinkSync(path.join(libDir, "libssl.so.1"))).toBe("libssl.so.1.1");
    } else {
      expect(preparedLibDir).toBeNull();
    }
  });

  it("uses the dependency-scoped portable locale patch", () => {
    const source = fs.readFileSync(require.resolve("embedded-postgres"), "utf8");

    expect(source).toContain("const LC_MESSAGES_LOCALE = 'C';");
    expect(source).toContain("globalThis.process.env");
  });
});
