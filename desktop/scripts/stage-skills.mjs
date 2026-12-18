// The server and the Claude and Codex adapters load the bundled CorpForge
// skills (corpforge, corpforge-board, para-memory-files, ...) from a `skills`
// folder next to their package. The npm release copies the repository's
// `skills/` folder into those three packages (scripts/release.sh); the staged
// desktop runtime needs the same copies, or its agents get none of them.
import fs from "node:fs";
import path from "node:path";

/** Package folders, relative to the staged server, that receive `skills/`. */
export const SKILL_TARGETS = [
  ".",
  path.join("node_modules", "@corpforge", "adapter-claude-local"),
  path.join("node_modules", "@corpforge", "adapter-codex-local"),
];

export function copyBundledSkills({ repoRoot, stageServer, fsImpl = fs }) {
  const source = path.join(repoRoot, "skills");
  const marker = path.join(source, "corpforge", "SKILL.md");
  if (!fsImpl.existsSync(marker)) {
    throw new Error(`Missing ${marker}: the repository skills folder is incomplete.`);
  }
  const copied = [];
  for (const target of SKILL_TARGETS) {
    const packageDir = path.join(stageServer, target);
    if (!fsImpl.existsSync(packageDir)) {
      throw new Error(`Missing staged package ${packageDir}: cannot add the bundled skills to it.`);
    }
    const destination = path.join(packageDir, "skills");
    fsImpl.rmSync(destination, { recursive: true, force: true });
    fsImpl.cpSync(source, destination, { recursive: true });
    copied.push(destination);
  }
  return copied;
}
