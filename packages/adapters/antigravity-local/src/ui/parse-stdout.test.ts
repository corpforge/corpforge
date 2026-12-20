import { describe, expect, it } from "vitest";
import { buildAntigravityLocalConfig } from "./build-config.js";
import { parseAntigravityStdoutLine } from "./parse-stdout.js";

const ts = "2026-12-20T00:00:00.000Z";
const step = (value: Record<string, unknown>) =>
  JSON.stringify({ event: "step_update", step_update: { conversation_id: "c1", step_index: 2, ...value } });

describe("parseAntigravityStdoutLine", () => {
  it("shows the conversation and streams text as deltas", () => {
    expect(parseAntigravityStdoutLine('{"event":"init","conversation_id":"c1","init":{"model":"m"}}', ts)).toEqual([
      { kind: "init", ts, model: "m", sessionId: "c1" },
    ]);
    expect(parseAntigravityStdoutLine(step({ state: "ACTIVE", step_type: "agent_response", text_delta: "ho" }), ts)).toEqual([
      { kind: "assistant", ts, text: "ho", delta: true },
    ]);
  });

  it("pairs a tool call with its result or error", () => {
    const tool = { step_type: "tool", tool_name: "run_command" };
    expect(parseAntigravityStdoutLine(step({ ...tool, state: "ACTIVE", tool_info: { parameters: { CommandLine: "ls" } } }), ts)).toEqual([
      { kind: "tool_call", ts, name: "run_command", input: { CommandLine: "ls" }, toolUseId: "c1:2" },
    ]);
    expect(parseAntigravityStdoutLine(step({ ...tool, state: "DONE", tool_info: { output: "a" } }), ts)).toEqual([
      { kind: "tool_result", ts, toolUseId: "c1:2", content: "a", isError: false },
    ]);
    expect(parseAntigravityStdoutLine(step({ ...tool, state: "ERROR", tool_info: { error: { message: "no" } } }), ts)).toEqual([
      { kind: "tool_result", ts, toolUseId: "c1:2", content: "no", isError: true },
    ]);
  });

  it("shows run errors, hides a successful result and keeps plain text", () => {
    expect(parseAntigravityStdoutLine('{"event":"result","result":{"status":"ERROR","error":"boom"}}', ts)).toEqual([
      { kind: "stderr", ts, text: "boom" },
    ]);
    expect(parseAntigravityStdoutLine('{"event":"result","result":{"status":"SUCCESS","response":"ok"}}', ts)).toEqual([]);
    expect(parseAntigravityStdoutLine("[corpforge] note", ts)).toEqual([{ kind: "stdout", ts, text: "[corpforge] note" }]);
  });
});

describe("buildAntigravityLocalConfig", () => {
  it("uses the default model and adds no effort setting", () => {
    const config = buildAntigravityLocalConfig({ envVars: "", thinkingEffort: "high" } as never);
    expect(config).toMatchObject({ model: "gemini-4-neon-high" });
    expect(config).not.toHaveProperty("effort");
  });
});
