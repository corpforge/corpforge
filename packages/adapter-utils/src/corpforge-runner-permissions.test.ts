import { resolveCorpForgeRunnerPiThinkingLevel } from "./corpforge-runner-permissions.js";
import { describe, expect, it } from "vitest";

import {
  CORPFORGE_RUNNER_DEFAULT_MODELS,
  CORPFORGE_RUNNER_ACPX_PROFILES,
  corpforgeRunnerTransitionConfig,
  isCorpForgeRunnerProvider,
  resolveCorpForgeRunnerModel,
  resolveCorpForgeRunnerPermissionMode,
  resolveCorpForgeRunnerCursorMode,
} from "./corpforge-runner-permissions.js";

describe("CorpForge Runner permission defaults", () => {
  it("exposes qualified Kimi Code with an explicit runtime credential", () => {
    expect(CORPFORGE_RUNNER_ACPX_PROFILES.find(profile => profile.value === "kimi"))
      .toMatchObject({ qualified: true, credentialEnvironment: ["KIMI_API_KEY"] });
  });
  it("marks Pi and Copilot qualified with their provider credential bindings", () => {
    expect(CORPFORGE_RUNNER_ACPX_PROFILES.find(profile => profile.value === "pi"))
      .toMatchObject({ qualified: true, credentialEnvironment: expect.arrayContaining(["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) });
    expect(CORPFORGE_RUNNER_ACPX_PROFILES.find(profile => profile.value === "copilot"))
      .toMatchObject({ qualified: true, credentialEnvironment: ["COPILOT_GITHUB_TOKEN"] });
  });
  it("defaults Codex to the only qualified non-interactive mode", () => {
    expect(resolveCorpForgeRunnerPermissionMode("codex", undefined)).toBe(
      "never",
    );
    expect(resolveCorpForgeRunnerPermissionMode("codex", "on-request")).toBe("never");
    expect(resolveCorpForgeRunnerPermissionMode("codex", "untrusted")).toBe("never");
  });

  it("defaults Claude and OpenCode to full auto", () => {
    expect(resolveCorpForgeRunnerPermissionMode("opencode", undefined)).toBe(
      "allow",
    );
    expect(resolveCorpForgeRunnerPermissionMode("acpx", undefined)).toBe(
      "approve-all",
    );
  });

  it.each(["approve-corpforge", "approve-reads", "deny-all", "approve-all"])("preserves explicit Claude %s settings", (mode) => {
    expect(resolveCorpForgeRunnerPermissionMode("acpx", mode)).toBe(mode);
  });

  it.each([
    ["claude_local", "acpxPermissionMode", "approve-all"],
    ["codex_local", "codexPermissionMode", "never"],
    ["opencode_local", "opencodePermissionMode", "allow"],
    ["pi_local", "acpxPermissionMode", "approve-all"],
    ["grok_local", "acpxPermissionMode", "approve-all"],
  ])("uses full auto when converting %s to the new runner", (adapter, key, value) => {
    expect(corpforgeRunnerTransitionConfig(adapter, undefined)).toMatchObject({ [key]: value });
  });

  it("keeps Pi models explicit during conversion", () => {
    expect(corpforgeRunnerTransitionConfig("pi_local", undefined)).toMatchObject({ provider: "acpx", acpxAgent: "pi", model: "" });
    expect(corpforgeRunnerTransitionConfig("pi_local", "openrouter/provider/model")).toMatchObject({ provider: "acpx", acpxAgent: "pi", model: "openrouter/provider/model" });
  });

  it("keeps Grok's harness and model when converting its adapter", () => {
    expect(corpforgeRunnerTransitionConfig("grok_local", "grok-4.7"))
      .toMatchObject({ provider: "acpx", acpxAgent: "grok", model: "grok-4.7" });
  });

  it.each([undefined, "", "grok-build"])("resolves Grok's legacy default %s to the native model", model => {
    expect(corpforgeRunnerTransitionConfig("grok_local", model)).toMatchObject({ model: "grok-4.7" });
  });

  it("recognizes only exact provider identifiers", () => {
    expect(isCorpForgeRunnerProvider("cursor_cloud")).toBe(true);
    expect(isCorpForgeRunnerProvider("codex")).toBe(true);
    expect(isCorpForgeRunnerProvider("opencode")).toBe(true);
    expect(isCorpForgeRunnerProvider("claude_managed")).toBe(true);
    expect(isCorpForgeRunnerProvider("aws_agentcore")).toBe(true);
    expect(isCorpForgeRunnerProvider("acpx")).toBe(true);
    expect(isCorpForgeRunnerProvider("toString")).toBe(false);
    expect(isCorpForgeRunnerProvider("__proto__")).toBe(false);
  });

  it("keeps managed provider permissions under the qualified profile", () => {
    expect(resolveCorpForgeRunnerPermissionMode("cursor_cloud", "never")).toBe("provider-managed");
    expect(resolveCorpForgeRunnerPermissionMode("claude_managed", "never"))
      .toBe("provider-managed");
    expect(resolveCorpForgeRunnerPermissionMode("aws_agentcore", "approve-all"))
      .toBe("provider-managed");
  });

  it("converts Cursor Cloud without substituting an implicit model or adding command permission controls", () => {
    expect(corpforgeRunnerTransitionConfig("cursor_cloud", "custom-model")).toEqual({ provider: "cursor_cloud", model: "custom-model", lifecycleMode: "per_turn" });
    expect(corpforgeRunnerTransitionConfig("cursor_cloud", undefined)).toEqual({ provider: "cursor_cloud", model: "", lifecycleMode: "per_turn" });
  });

  it("uses the Codex default for missing or blank models", () => {
    expect(resolveCorpForgeRunnerModel("codex", undefined)).toBe(
      CORPFORGE_RUNNER_DEFAULT_MODELS.codex,
    );
    expect(resolveCorpForgeRunnerModel("codex", "   ")).toBe(
      CORPFORGE_RUNNER_DEFAULT_MODELS.codex,
    );
  });

  it("preserves an explicit Codex model", () => {
    expect(resolveCorpForgeRunnerModel("codex", "gpt-5.5")).toBe("gpt-5.5");
    expect(resolveCorpForgeRunnerModel("codex", "  gpt-5.5  ")).toBe("gpt-5.5");
  });
});


describe("Cursor session mode admission", () => {
  it.each([undefined, "agent", "plan", "ask"])("retains mode %s with an explicit Cursor default", mode => {
    expect(resolveCorpForgeRunnerCursorMode("acpx", "cursor", mode)).toBe(mode ?? "agent");
  });
  it.each([null, "", "auto", "PLAN", true, {}, ["plan"]])("rejects invalid mode %j", mode => {
    expect(() => resolveCorpForgeRunnerCursorMode("acpx", "cursor", mode)).toThrow("Cursor session mode");
  });
  it.each([["codex", "cursor"], ["acpx", "copilot"], ["acpx", "pi"], ["acpx", "claude"]])("rejects mode on %s/%s", (provider, agent) => {
    expect(resolveCorpForgeRunnerCursorMode(provider, agent, undefined)).toBeUndefined();
    expect(() => resolveCorpForgeRunnerCursorMode(provider, agent, "plan")).toThrow("only for Cursor");
  });
});

describe("Pi thinking configuration", () => {
  it.each([undefined, "off", "low", "high", "max"] as const)("persists exact level %s with low as the fresh-config default", value => {
    expect(resolveCorpForgeRunnerPiThinkingLevel("acpx", "pi", value)).toBe(value ?? "low");
  });
  it.each(["medium", "minimal", "xhigh", "", null, 1])("rejects unsupported alias %s", value => {
    expect(() => resolveCorpForgeRunnerPiThinkingLevel("acpx", "pi", value)).toThrow();
  });
  it("rejects foreign provider settings", () => {
    expect(() => resolveCorpForgeRunnerPiThinkingLevel("codex", "pi", "low")).toThrow(/only/);
    expect(() => resolveCorpForgeRunnerPiThinkingLevel("acpx", "cursor", "low")).toThrow(/only/);
    expect(resolveCorpForgeRunnerPiThinkingLevel("codex", undefined, undefined)).toBeUndefined();
  });
});
