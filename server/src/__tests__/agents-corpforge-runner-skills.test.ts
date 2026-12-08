import { describe, expect, it } from "vitest";
import { CORPFORGE_RUNNER_DEFAULT_MODELS } from "@corpforge/adapter-utils/corpforge-runner-permissions";
import {
  normalizeCorpForgeOperationalSkillPreference,
  normalizeCorpForgeRunnerAdapterConfig,
  CORPFORGE_OPERATIONAL_SKILL_KEY,
  resolveLegacyCorpForgeDesiredSkillNames,
} from "@corpforge/adapter-utils/server-utils";

const legacyConfig = {
  corpforgeSkillSync: {
    desiredSkills: [CORPFORGE_OPERATIONAL_SKILL_KEY],
  },
};

describe("corpforge_runner operational skill normalization", () => {
  it("applies full-auto native runner defaults at persistence boundaries", () => {
    expect(normalizeCorpForgeRunnerAdapterConfig("corpforge_runner", {})).toEqual({
      provider: "codex",
      model: CORPFORGE_RUNNER_DEFAULT_MODELS.codex,
      codexPermissionMode: "never",
    });
  });

  it("repairs an existing blank model without replacing an explicit model", () => {
    expect(normalizeCorpForgeRunnerAdapterConfig("corpforge_runner", { model: "" }))
      .toMatchObject({ model: CORPFORGE_RUNNER_DEFAULT_MODELS.codex });
    expect(normalizeCorpForgeRunnerAdapterConfig("corpforge_runner", { model: "gpt-5.5" }))
      .toMatchObject({ model: "gpt-5.5" });
  });

  it("does not replace a non-Codex provider model with the Codex default", () => {
    expect(normalizeCorpForgeRunnerAdapterConfig("corpforge_runner", {
      provider: "claude_managed",
      model: "claude-sonnet-5",
    })).toMatchObject({
      provider: "claude_managed",
      model: "claude-sonnet-5",
    });
  });

  it("removes the legacy operational skill while preserving optional skills", () => {
    const normalized = normalizeCorpForgeOperationalSkillPreference("corpforge_runner", {
      corpforgeSkillSync: {
        desiredSkills: [CORPFORGE_OPERATIONAL_SKILL_KEY, "company-1/reviewer"],
      },
    });

    expect(normalized).toEqual({
      corpforgeSkillSync: { desiredSkills: ["company-1/reviewer"] },
    });
  });

  it("restores the required operational skill through the legacy resolver after switching back", () => {
    const normalized = normalizeCorpForgeOperationalSkillPreference("corpforge_runner", legacyConfig);
    expect(resolveLegacyCorpForgeDesiredSkillNames(normalized, [{
      key: CORPFORGE_OPERATIONAL_SKILL_KEY,
      runtimeName: "corpforge",
    }])).toEqual([CORPFORGE_OPERATIONAL_SKILL_KEY]);
  });

  it("does not change direct adapter preferences", () => {
    expect(normalizeCorpForgeOperationalSkillPreference("codex_local", legacyConfig)).toBe(legacyConfig);
  });
});
