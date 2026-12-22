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

function resolveAntigravitySkillsHome(config: Record<string, unknown>): string {
  const home = parseObject(config.env).HOME;
  return path.join(typeof home === "string" && home.trim() ? path.resolve(home.trim()) : os.homedir(), ".gemini", "config", "skills");
}

async function buildAntigravitySkillSnapshot(config: Record<string, unknown>): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readCorpforgeRuntimeSkillEntries(config, moduleDir);
  const skillsHome = resolveAntigravitySkillsHome(config);
  return buildRuntimeMountedSkillSnapshot({
    adapterType: "antigravity_local",
    availableEntries,
    desiredSkills: resolveLegacyCorpforgeDesiredSkillNames(config, availableEntries),
    configuredDetail: "Will be copied into a temporary directory for the next run.",
    externalInstalled: await readInstalledSkillTargets(skillsHome),
    externalLocationLabel: "~/.gemini/config/skills",
    externalDetail: "Installed outside CorpForge management in the Antigravity skills home.",
    skillsHome,
  });
}

export async function listAntigravitySkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return buildAntigravitySkillSnapshot(ctx.config);
}

export async function syncAntigravitySkills(
  ctx: AdapterSkillContext,
  _desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  return buildAntigravitySkillSnapshot(ctx.config);
}
