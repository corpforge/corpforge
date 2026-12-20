import { describe, expect, it } from "vitest";
import {
  createAntigravityUsageCounter,
  extractAntigravityRuntimeEvents,
  isAntigravityAuthRequiredError,
  isAntigravitySessionUnrecoverableError,
  parseAntigravityStream,
} from "./parse.js";

const step = (value: Record<string, unknown>) =>
  JSON.stringify({ event: "step_update", step_update: { conversation_id: "c1", ...value } });
const result = (value: Record<string, unknown>) =>
  JSON.stringify({ event: "result", result: { conversation_id: "c1", ...value } });

const resumedRun = [
  JSON.stringify({ event: "init", conversation_id: "c1", init: { model: "gemini-4-hydrogen-low", cwd: "C:\\work", tools: ["run_command"] } }),
  step({ step_index: 5, state: "DONE", step_type: "agent_response", usage: { input_tokens: 10237, output_tokens: 113, thinking_tokens: 59, cache_read_tokens: 0, total_tokens: 10350 } }),
  step({ step_index: 6, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" } } }),
  step({ step_index: 6, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "echo hi" }, output: "hi" } }),
  step({ step_index: 7, state: "ACTIVE", step_type: "agent_response", text_delta: "hi" }),
  step({ step_index: 7, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: { input_tokens: 2362, output_tokens: 20, thinking_tokens: 15, cache_read_tokens: 8025, total_tokens: 2382 } }),
  result({ status: "SUCCESS", response: "hi\n", usage: { input_tokens: 26313, output_tokens: 250, thinking_tokens: 120, cache_read_tokens: 16050, total_tokens: 26563 } }),
];

describe("parseAntigravityStream", () => {
  it("reads the conversation, the final text and the tools", () => {
    expect(parseAntigravityStream(resumedRun.join("\r\n"))).toEqual({
      sessionId: "c1",
      summary: "hi",
      toolCalls: [{ id: "c1:6", name: "run_command", arguments: { CommandLine: "echo hi" } }],
      toolResults: [{ toolCallId: "c1:6", content: "hi", isError: false }],
      errorMessage: null,
    });
  });

  it("marks a failed tool and keeps its message", () => {
    const parsed = parseAntigravityStream(
      step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: {}, error: { type: "TOOL_ERROR", message: "file does not exist" } } }),
    );
    expect(parsed.toolResults).toEqual([{ toolCallId: "c1:2", content: "file does not exist", isError: true }]);
    expect(parsed.errorMessage).toBeNull();
  });

  it("reports a failed run and keeps the last text when it was cut off", () => {
    expect(parseAntigravityStream(result({ conversation_id: "", status: "ERROR", error: "invalid model selection" }))).toMatchObject({
      sessionId: null,
      errorMessage: "invalid model selection",
    });
    expect(parseAntigravityStream(step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "partial" })).summary).toBe("partial");
  });

  it("recognizes a missing conversation and a missing sign-in", () => {
    const missing = parseAntigravityStream(result({ status: "ERROR", error: 'conversation "c1" not found' }));
    expect(isAntigravitySessionUnrecoverableError(missing, "")).toBe(true);
    expect(isAntigravitySessionUnrecoverableError(parseAntigravityStream(resumedRun.join("\n")), "")).toBe(false);
    expect(isAntigravityAuthRequiredError("authentication failed or timed out")).toBe(true);
    expect(isAntigravityAuthRequiredError("invalid model selection")).toBe(false);
  });
});

describe("createAntigravityUsageCounter", () => {
  it("counts this run only, not the cumulative total of a resumed conversation", () => {
    const counter = createAntigravityUsageCounter();
    for (const line of resumedRun) counter.push(line);
    expect(counter.total()).toEqual({ inputTokens: 12599, cachedInputTokens: 8025, outputTokens: 133 });
  });

  it("counts a repeated step once", () => {
    const counter = createAntigravityUsageCounter();
    counter.push(resumedRun[1]!);
    counter.push(resumedRun[1]!);
    expect(counter.total()).toEqual({ inputTokens: 10237, cachedInputTokens: 0, outputTokens: 113 });
  });
});

describe("extractAntigravityRuntimeEvents", () => {
  it("announces a tool once and forwards text", () => {
    expect(resumedRun.flatMap(extractAntigravityRuntimeEvents).map((event) => event.eventType)).toEqual([
      "tool_call",
      "assistant",
      "assistant",
    ]);
  });
});
