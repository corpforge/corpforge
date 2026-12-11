import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterSkillContext, AdapterSkillSnapshot } from "@corpforge/adapter-utils";
import {
  buildRuntimeMountedSkillSnapshot,
  parseObject,
  readCorpforgeRuntimeSkillEntries,
  readInstalledSkillTargets,
  resolveLegacyCorpforgeDesiredSkillNames,
} from "@corpforge/adapter-utils/server-utils";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function resolveKiroSkillsHome(config: Record<string, unknown>): string {
  const home = parseObject(config.env).HOME;
  return path.join(typeof home === "string" && home.trim() ? path.resolve(home.trim()) : os.homedir(), ".kiro", "skills");
}

async function buildKiroSkillSnapshot(config: Record<string, unknown>): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readCorpforgeRuntimeSkillEntries(config, moduleDir);
  const skillsHome = resolveKiroSkillsHome(config);
  return buildRuntimeMountedSkillSnapshot({
    adapterType: "kiro_local",
    availableEntries,
    desiredSkills: resolveLegacyCorpforgeDesiredSkillNames(config, availableEntries),
    configuredDetail: "Will be copied into a temporary directory for the next run.",
    externalInstalled: await readInstalledSkillTargets(skillsHome),
    externalLocationLabel: "~/.kiro/skills",
    externalDetail: "Installed outside CorpForge management in the Kiro skills home.",
    skillsHome,
  });
}

export async function listKiroSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return buildKiroSkillSnapshot(ctx.config);
}

/** Skills are mounted per run, so syncing only recomputes the snapshot. */
export async function syncKiroSkills(
  ctx: AdapterSkillContext,
  _desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  return buildKiroSkillSnapshot(ctx.config);
}
