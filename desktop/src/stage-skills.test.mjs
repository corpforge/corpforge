import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SKILL_TARGETS, copyBundledSkills } from "../scripts/stage-skills.mjs";

function makeLayout({ skills = true, adapters = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "corpforge-stage-skills-"));
  const repoRoot = path.join(root, "repo");
  const stageServer = path.join(root, "stage", "server");
  fs.mkdirSync(stageServer, { recursive: true });
  if (skills) {
    fs.mkdirSync(path.join(repoRoot, "skills", "corpforge", "references"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "skills", "corpforge", "SKILL.md"), "---\nname: corpforge\n---\n");
    fs.writeFileSync(path.join(repoRoot, "skills", "corpforge", "references", "api.md"), "# API\n");
  }
  if (adapters) {
    for (const target of SKILL_TARGETS.slice(1)) fs.mkdirSync(path.join(stageServer, target), { recursive: true });
  }
  return { root, repoRoot, stageServer };
}

test("copies the repository skills next to the server and the Claude and Codex adapters", () => {
  const { root, repoRoot, stageServer } = makeLayout();
  try {
    const copied = copyBundledSkills({ repoRoot, stageServer });
    assert.deepEqual(copied, SKILL_TARGETS.map((target) => path.join(stageServer, target, "skills")));
    for (const dir of copied) {
      assert.ok(fs.existsSync(path.join(dir, "corpforge", "SKILL.md")), `missing SKILL.md in ${dir}`);
      assert.ok(fs.existsSync(path.join(dir, "corpforge", "references", "api.md")), `missing references in ${dir}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("targets the same packages as the npm release", () => {
  assert.deepEqual(SKILL_TARGETS, [
    ".",
    path.join("node_modules", "@corpforge", "adapter-claude-local"),
    path.join("node_modules", "@corpforge", "adapter-codex-local"),
  ]);
});

test("fails when the repository has no CorpForge skill", () => {
  const { root, repoRoot, stageServer } = makeLayout({ skills: false });
  try {
    assert.throws(() => copyBundledSkills({ repoRoot, stageServer }), /skills[\\/]corpforge[\\/]SKILL\.md/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fails when a staged adapter package is missing", () => {
  const { root, repoRoot, stageServer } = makeLayout({ adapters: false });
  try {
    assert.throws(() => copyBundledSkills({ repoRoot, stageServer }), /adapter-claude-local/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
