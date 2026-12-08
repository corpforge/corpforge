import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterSkillContext,
  AdapterSkillSnapshot,
} from "@corpforge/adapter-utils";
import {
  buildRuntimeMountedSkillSnapshot,
  readCorpforgeRuntimeSkillEntries,
  resolveLegacyCorpforgeDesiredSkillNames,
  resolveCorpforgeDesiredSkillNames,
} from "@corpforge/adapter-utils/server-utils";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

async function buildCodexSkillSnapshot(
  config: Record<string, unknown>,
  adapterType: string,
): Promise<AdapterSkillSnapshot> {
  const availableEntries = await readCorpforgeRuntimeSkillEntries(config, __moduleDir);
  const desiredSkills = adapterType === "corpforge_runner"
    ? resolveCorpforgeDesiredSkillNames(config, availableEntries)
    : resolveLegacyCorpforgeDesiredSkillNames(config, availableEntries);
  return buildRuntimeMountedSkillSnapshot({
    adapterType,
    availableEntries,
    desiredSkills,
    configuredDetail: "Will be linked into the effective CODEX_HOME/skills/ directory on the next run.",
  });
}

export async function listCodexSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return buildCodexSkillSnapshot(ctx.config, ctx.adapterType);
}

export async function syncCodexSkills(
  ctx: AdapterSkillContext,
  _desiredSkills: string[],
): Promise<AdapterSkillSnapshot> {
  return buildCodexSkillSnapshot(ctx.config, ctx.adapterType);
}

export function resolveCodexDesiredSkillNames(
  config: Record<string, unknown>,
  availableEntries: Array<{ key: string; required?: boolean }>,
) {
  return resolveLegacyCorpforgeDesiredSkillNames(config, availableEntries);
}
