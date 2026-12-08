import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCodexSkillsInjected } from "@corpforge/adapter-codex-local/server";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function createCorpForgeRepoSkill(root: string, skillName: string) {
  await fs.mkdir(path.join(root, "server"), { recursive: true });
  await fs.mkdir(path.join(root, "packages", "adapter-utils"), { recursive: true });
  await fs.mkdir(path.join(root, "skills", skillName), { recursive: true });
  await fs.writeFile(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n", "utf8");
  await fs.writeFile(path.join(root, "package.json"), '{"name":"corpforge"}\n', "utf8");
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
  const corpforgeKey = "corpforge/corpforge/corpforge";
  const createAgentKey = "corpforge/corpforge/corpforge-create-agent";
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  it("repairs a Codex CorpForge skill symlink that still points at another live checkout", async () => {
    const currentRepo = await makeTempDir("corpforge-codex-current-");
    const oldRepo = await makeTempDir("corpforge-codex-old-");
    const skillsHome = await makeTempDir("corpforge-codex-home-");
    cleanupDirs.add(currentRepo);
    cleanupDirs.add(oldRepo);
    cleanupDirs.add(skillsHome);

    await createCorpForgeRepoSkill(currentRepo, "corpforge");
    await createCorpForgeRepoSkill(currentRepo, "corpforge-create-agent");
    await createCorpForgeRepoSkill(oldRepo, "corpforge");
    await fs.symlink(path.join(oldRepo, "skills", "corpforge"), path.join(skillsHome, "corpforge"));

    const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    await ensureCodexSkillsInjected(
      async (stream, chunk) => {
        logs.push({ stream, chunk });
      },
      {
        skillsHome,
        skillsEntries: [
          {
            key: corpforgeKey,
            runtimeName: "corpforge",
            source: path.join(currentRepo, "skills", "corpforge"),
          },
          {
            key: createAgentKey,
            runtimeName: "corpforge-create-agent",
            source: path.join(currentRepo, "skills", "corpforge-create-agent"),
          },
        ],
      },
    );

    expect(await fs.realpath(path.join(skillsHome, "corpforge"))).toBe(
      await fs.realpath(path.join(currentRepo, "skills", "corpforge")),
    );
    expect(await fs.realpath(path.join(skillsHome, "corpforge-create-agent"))).toBe(
      await fs.realpath(path.join(currentRepo, "skills", "corpforge-create-agent")),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        stream: "stdout",
        chunk: expect.stringContaining('Repaired Codex skill "corpforge"'),
      }),
    );
    expect(logs).toContainEqual(
      expect.objectContaining({
        stream: "stdout",
        chunk: expect.stringContaining('Injected Codex skill "corpforge-create-agent"'),
      }),
    );
  });

  it("preserves a custom Codex skill symlink outside CorpForge repo checkouts", async () => {
    const currentRepo = await makeTempDir("corpforge-codex-current-");
    const customRoot = await makeTempDir("corpforge-codex-custom-");
    const skillsHome = await makeTempDir("corpforge-codex-home-");
    cleanupDirs.add(currentRepo);
    cleanupDirs.add(customRoot);
    cleanupDirs.add(skillsHome);

    await createCorpForgeRepoSkill(currentRepo, "corpforge");
    await createCustomSkill(customRoot, "corpforge");
    await fs.symlink(path.join(customRoot, "custom", "corpforge"), path.join(skillsHome, "corpforge"));

    await ensureCodexSkillsInjected(async () => {}, {
      skillsHome,
      skillsEntries: [{
        key: corpforgeKey,
        runtimeName: "corpforge",
        source: path.join(currentRepo, "skills", "corpforge"),
      }],
    });

    expect(await fs.realpath(path.join(skillsHome, "corpforge"))).toBe(
      await fs.realpath(path.join(customRoot, "custom", "corpforge")),
    );
  });

  it("prunes broken symlinks for unavailable CorpForge repo skills before Codex starts", async () => {
    const currentRepo = await makeTempDir("corpforge-codex-current-");
    const oldRepo = await makeTempDir("corpforge-codex-old-");
    const skillsHome = await makeTempDir("corpforge-codex-home-");
    cleanupDirs.add(currentRepo);
    cleanupDirs.add(oldRepo);
    cleanupDirs.add(skillsHome);

    await createCorpForgeRepoSkill(currentRepo, "corpforge");
    await createCorpForgeRepoSkill(oldRepo, "agent-browser");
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
          key: corpforgeKey,
          runtimeName: "corpforge",
          source: path.join(currentRepo, "skills", "corpforge"),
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

  it("preserves other live CorpForge skill symlinks in the shared workspace skill directory", async () => {
    const currentRepo = await makeTempDir("corpforge-codex-current-");
    const skillsHome = await makeTempDir("corpforge-codex-home-");
    cleanupDirs.add(currentRepo);
    cleanupDirs.add(skillsHome);

    await createCorpForgeRepoSkill(currentRepo, "corpforge");
    await createCorpForgeRepoSkill(currentRepo, "agent-browser");
    await fs.symlink(
      path.join(currentRepo, "skills", "agent-browser"),
      path.join(skillsHome, "agent-browser"),
    );

    await ensureCodexSkillsInjected(async () => {}, {
      skillsHome,
      skillsEntries: [{
        key: corpforgeKey,
        runtimeName: "corpforge",
        source: path.join(currentRepo, "skills", "corpforge"),
      }],
    });

    expect((await fs.lstat(path.join(skillsHome, "corpforge"))).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(path.join(skillsHome, "agent-browser"))).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(path.join(skillsHome, "agent-browser"))).toBe(
      await fs.realpath(path.join(currentRepo, "skills", "agent-browser")),
    );
  });
});
