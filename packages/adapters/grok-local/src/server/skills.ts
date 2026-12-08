import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterSkillContext,
  AdapterSkillSnapshot,
} from "@corpforge/adapter-utils";
import {
  buildRuntimeMountedSkillSnapshot,
  readCorpForgeRuntimeSkillEntries,
  resolveLegacyCorpForgeDesiredSkillNames,
} from "@corpforge/adapter-utils/server-utils";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

async function buildGrokSkillSnapshot(
  config: Record<string, unknown>,
): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readCorpForgeRuntimeSkillEntries(config, __moduleDir);
  const desiredSkills = resolveLegacyCorpForgeDesiredSkillNames(config, availableEntries);
  return buildRuntimeMountedSkillSnapshot({
    adapterType: "grok_local",
    availableEntries,
    desiredSkills,
    configuredDetail: "Will be copied into `.claude/skills` in the execution workspace on the next run.",
  });
}

export async function listGrokSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return buildGrokSkillSnapshot(ctx.config);
}

export async function syncGrokSkills(
  ctx: AdapterSkillContext,
  _desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  return buildGrokSkillSnapshot(ctx.config);
}
