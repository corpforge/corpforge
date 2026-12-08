import { describe, expect, it } from "vitest";
import { buildGrokAccessPrompt, buildGrokRoutinePrompt } from "./grok-bot-setup-prompt";
describe("Grok Bot onboarding instructions", () => {
  it("keeps pairing and routine credentials out of chat instructions", () => {
    const access = buildGrokAccessPrompt("https://crewforge.example/mcp/runner", "Night Shift");
    expect(access).toContain("crewforge_grok_inbox");
    expect(access).toContain("enter the one-use pairing code there");
    expect(access).not.toContain("crewforge_dot_");
    const routine = buildGrokRoutinePrompt("11111111-1111-4111-8111-111111111111", "Night Shift");
    expect(routine).toContain("crewforge_grok_ack_wake");
    expect(routine).toContain("bindingGeneration");
    expect(routine).toContain("crewforge_grok_request_turn");
    expect(routine).toContain("crewforge_grok_operation_status");
    expect(routine).toContain("before finishing, drain crewforge_grok_inbox");
    expect(routine).not.toContain("crewforge_dot_");
    expect(routine).not.toContain("Bearer ");
  });
});
