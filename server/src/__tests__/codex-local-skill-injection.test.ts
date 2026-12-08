import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCodexSkillsInjected } from "@crewforge/adapter-codex-local/server";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function createCrewforgeRepoSkill(root: string, skillName: string) {
  await fs.mkdir(path.join(root, "server"), { recursive: true });
  await fs.mkdir(path.join(root, "packages", "adapter-utils"), { recursive: true });
  await fs.mkdir(path.join(root, "skills", skillName), { recursive: true });
  await fs.writeFile(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n", "utf8");
  await fs.writeFile(path.join(root, "package.json"), '{"name":"crewforge"}\n', "utf8");
  await fs.writeFile(
    path.join(root, "skills", skillName, "SKILL.md"),
    `---\nname: ${skillName}\n---\n`,
    "utf8",
  );
}

async function createCustomSkill(root: string, skillName: string) {
  await fs.mkdir(path.join(root, "custom", skillName), { recursive: true });
  await fs.writeFile(
    path.join(root, "custom", skillName, "SKILL.md"),
    `---\nname: ${skillName}\n---\n`,
    "utf8",
  );
}

describe("codex local adapter skill injection", () => {
  const crewforgeKey = "enrik-0/crewforge/crewforge";
  const createAgentKey = "enrik-0/crewforge/crewforge-create-agent";
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  it("repairs a Codex Crewforge skill symlink that still points at another live checkout", async () => {
    const currentRepo = await makeTempDir("crewforge-codex-current-");
    const oldRepo = await makeTempDir("crewforge-codex-old-");
    const skillsHome = await makeTempDir("crewforge-codex-home-");
    cleanupDirs.add(currentRepo);
    cleanupDirs.add(oldRepo);
    cleanupDirs.add(skillsHome);

    await createCrewforgeRepoSkill(currentRepo, "crewforge");
    await createCrewforgeRepoSkill(currentRepo, "crewforge-create-agent");
    await createCrewforgeRepoSkill(oldRepo, "crewforge");
    await fs.symlink(path.join(oldRepo, "skills", "crewforge"), path.join(skillsHome, "crewforge"));

    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    await ensureCodexSkillsInjected(
      async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
      {
        skillsHome,
        skillsEntries: [
          {
            key: crewforgeKey,
            runtimeName: "crewforge",
            source: path.join(currentRepo, "skills", "crewforge"),
          },
          {
            key: createAgentKey,
            runtimeName: "crewforge-create-agent",
            source: path.join(currentRepo, "skills", "crewforge-create-agent"),
          },
        ],
      },
    );

    expect(await fs.realpath(path.join(skillsHome, "crewforge"))).toBe(
      await fs.realpath(path.join(currentRepo, "skills", "crewforge")),
    );
    expect(await fs.realpath(path.join(skillsHome, "crewforge-create-agent"))).toBe(
      await fs.realpath(path.join(currentRepo, "skills", "crewforge-create-agent")),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        stream: "stdout",
        chunk: expect.stringContaining('Repaired Codex skill "crewforge"'),
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        stream: "stdout",
        chunk: expect.stringContaining('Injected Codex skill "crewforge-create-agent"'),
      }),
    );
  });

  it("preserves a custom Codex skill symlink outside Crewforge repo checkouts", async () => {
    const currentRepo = await makeTempDir("crewforge-codex-current-");
    const customRoot = await makeTempDir("crewforge-codex-custom-");
    const skillsHome = await makeTempDir("crewforge-codex-home-");
    cleanupDirs.add(currentRepo);
    cleanupDirs.add(customRoot);
    cleanupDirs.add(skillsHome);

    await createCrewforgeRepoSkill(currentRepo, "crewforge");
    await createCustomSkill(customRoot, "crewforge");
    await fs.symlink(path.join(customRoot, "custom", "crewforge"), path.join(skillsHome, "crewforge"));

    await ensureCodexSkillsInjected(async () => {}, {
      skillsHome,
      skillsEntries: [{
        key: crewforgeKey,
        runtimeName: "crewforge",
        source: path.join(currentRepo, "skills", "crewforge"),
      }],
    });

    expect(await fs.realpath(path.join(skillsHome, "crewforge"))).toBe(
      await fs.realpath(path.join(customRoot, "custom", "crewforge")),
    );
  });

  it("prunes broken symlinks for unavailable Crewforge repo skills before Codex starts", async () => {
    const currentRepo = await makeTempDir("crewforge-codex-current-");
    const oldRepo = await makeTempDir("crewforge-codex-old-");
    const skillsHome = await makeTempDir("crewforge-codex-home-");
    cleanupDirs.add(currentRepo);
    cleanupDirs.add(oldRepo);
    cleanupDirs.add(skillsHome);

    await createCrewforgeRepoSkill(currentRepo, "crewforge");
    await createCrewforgeRepoSkill(oldRepo, "agent-browser");
    const staleTarget = path.join(oldRepo, "skills", "agent-browser");
    await fs.symlink(staleTarget, path.join(skillsHome, "agent-browser"));
    await fs.rm(staleTarget, { recursive: true, force: true });

    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    await ensureCodexSkillsInjected(
      async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
      {
        skillsHome,
        skillsEntries: [{
          key: crewforgeKey,
          runtimeName: "crewforge",
          source: path.join(currentRepo, "skills", "crewforge"),
        }],
      },
    );

    await expect(fs.lstat(path.join(skillsHome, "agent-browser"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({
        stream: "stdout",
        chunk: expect.stringContaining('Removed stale Codex skill "agent-browser"'),
      }),
    );
  });

  it("preserves other live Crewforge skill symlinks in the shared workspace skill directory", async () => {
    const currentRepo = await makeTempDir("crewforge-codex-current-");
    const skillsHome = await makeTempDir("crewforge-codex-home-");
    cleanupDirs.add(currentRepo);
    cleanupDirs.add(skillsHome);

    await createCrewforgeRepoSkill(currentRepo, "crewforge");
    await createCrewforgeRepoSkill(currentRepo, "agent-browser");
    await fs.symlink(
      path.join(currentRepo, "skills", "agent-browser"),
      path.join(skillsHome, "agent-browser"),
    );

    await ensureCodexSkillsInjected(async () => {}, {
      skillsHome,
      skillsEntries: [{
        key: crewforgeKey,
        runtimeName: "crewforge",
        source: path.join(currentRepo, "skills", "crewforge"),
      }],
    });

    expect((await fs.lstat(path.join(skillsHome, "crewforge"))).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(path.join(skillsHome, "agent-browser"))).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(path.join(skillsHome, "agent-browser"))).toBe(
      await fs.realpath(path.join(currentRepo, "skills", "agent-browser")),
    );
  });
});
