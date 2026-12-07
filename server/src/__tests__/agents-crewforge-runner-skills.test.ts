import { describe, expect, it } from "vitest";
import { CREWFORGE_RUNNER_DEFAULT_MODELS } from "@crewforge/adapter-utils/crewforge-runner-permissions";
import {
  normalizeCrewforgeOperationalSkillPreference,
  normalizeCrewforgeRunnerAdapterConfig,
  CREWFORGE_OPERATIONAL_SKILL_KEY,
  resolveLegacyCrewforgeDesiredSkillNames,
} from "@crewforge/adapter-utils/server-utils";

const legacyConfig = {
  crewforgeSkillSync: {
    desiredSkills: [CREWFORGE_OPERATIONAL_SKILL_KEY],
  },
};

describe("crewforge_runner operational skill normalization", () => {
  it("applies full-auto native runner defaults at persistence boundaries", () => {
    expect(normalizeCrewforgeRunnerAdapterConfig("crewforge_runner", {})).toEqual({
      provider: "codex",
      model: CREWFORGE_RUNNER_DEFAULT_MODELS.codex,
      codexPermissionMode: "never",
    });
  });

  it("repairs an existing blank model without replacing an explicit model", () => {
    expect(normalizeCrewforgeRunnerAdapterConfig("crewforge_runner", { model: "" }))
      .toMatchObject({ model: CREWFORGE_RUNNER_DEFAULT_MODELS.codex });
    expect(normalizeCrewforgeRunnerAdapterConfig("crewforge_runner", { model: "gpt-5.5" }))
      .toMatchObject({ model: "gpt-5.5" });
  });

  it("does not replace a non-Codex provider model with the Codex default", () => {
    expect(normalizeCrewforgeRunnerAdapterConfig("crewforge_runner", {
      provider: "claude_managed",
      model: "claude-sonnet-5",
    })).toMatchObject({
      provider: "claude_managed",
      model: "claude-sonnet-5",
    });
  });

  it("removes the legacy operational skill while preserving optional skills", () => {
    const normalized = normalizeCrewforgeOperationalSkillPreference("crewforge_runner", {
      crewforgeSkillSync: {
        desiredSkills: [CREWFORGE_OPERATIONAL_SKILL_KEY, "company-1/reviewer"],
      },
    });

    expect(normalized).toEqual({
      crewforgeSkillSync: { desiredSkills: ["company-1/reviewer"] },
    });
  });

  it("restores the required operational skill through the legacy resolver after switching back", () => {
    const normalized = normalizeCrewforgeOperationalSkillPreference("crewforge_runner", legacyConfig);
    expect(resolveLegacyCrewforgeDesiredSkillNames(normalized, [{
      key: CREWFORGE_OPERATIONAL_SKILL_KEY,
      runtimeName: "crewforge",
    }])).toEqual([CREWFORGE_OPERATIONAL_SKILL_KEY]);
  });

  it("does not change direct adapter preferences", () => {
    expect(normalizeCrewforgeOperationalSkillPreference("codex_local", legacyConfig)).toBe(legacyConfig);
  });
});
