import { describe, expect, it } from "vitest";
import {
  extractKiroRuntimeEvents,
  isKiroAuthRequiredError,
  isKiroSessionUnrecoverableError,
  parseKiroStream,
} from "./parse.js";

// Event shapes captured from kiro-cli 3.8.2 `chat --output-format stream-json`.
const SESSION = "sess_5fbc16ee-a1dc-4f7c-8ec6-be3502fab2a7";
const line = (type: string, data: Record<string, unknown>) => JSON.stringify({ type, data });
const update = (value: Record<string, unknown>) =>
  line("sessionUpdate", { sessionId: SESSION, update: value });
const chunk = (text: string) =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const toolCall = update({
  sessionUpdate: "tool_call",
  toolCallId: "toolu_1",
  title: "Read File",
  kind: "read",
  rawInput: { path: "nota.txt" },
});
const toolDone = update({
  sessionUpdate: "tool_call_update",
  toolCallId: "toolu_1",
  status: "completed",
  content: [{ type: "content", content: { type: "text", text: "hola" } }],
});
const metadata = (credits?: number) =>
  line("metadata", {
    sessionId: SESSION,
    ...(credits === undefined
      ? {}
      : { meteringUsage: [{ value: credits, unit: "credit", unitPlural: "credits" }] }),
    turnDurationMs: 3313,
  });

const successStream = [
  line("runStarted", { payloadSchema: "acp", acpProtocolVersion: 1, engine: "v3" }),
  chunk("Voy a leerlo."),
  toolCall,
  toolDone,
  chunk("ho"),
  chunk("la"),
  metadata(0.0099),
  // Cumulative for the whole session: must not be counted on top of metadata.
  update({
    sessionUpdate: "session_info_update",
    _meta: { kiro: { kind: "session_usage", credits: [{ usage: 0.5, unit: "credit" }] } },
  }),
  line("runFinished", { sessionId: SESSION, status: "success", stopReason: "end_turn", finalText: "hola" }),
].join("\n");

describe("parseKiroStream", () => {
  it("reads the session, final text, tools and per-turn credits", () => {
    const parsed = parseKiroStream(successStream);
    expect(parsed.sessionId).toBe(SESSION);
    expect(parsed.summary).toBe("hola");
    expect(parsed.toolCalls).toEqual([{ id: "toolu_1", name: "Read File", arguments: { path: "nota.txt" } }]);
    expect(parsed.toolResults).toEqual([{ toolCallId: "toolu_1", content: "hola", isError: false }]);
    expect(parsed.credits).toBeCloseTo(0.0099);
    expect(parsed.errorMessage).toBeNull();
  });

  it("falls back to the text after the last tool call when the run never finished", () => {
    const parsed = parseKiroStream([chunk("Voy a leerlo."), toolCall, chunk("ho"), chunk("la")].join("\n"));
    expect(parsed.summary).toBe("hola");
    expect(parsed.credits).toBeNull();
  });

  it("reads a prompt-stage runError", () => {
    const parsed = parseKiroStream([
      metadata(),
      line("runError", {
        sessionId: SESSION,
        stage: "prompt",
        message: "The model 'no-such-model' is not available.",
        errorType: "InvalidModelError",
      }),
    ].join("\n"));
    expect(parsed.errorMessage).toBe("The model 'no-such-model' is not available.");
    expect(parsed.errorType).toBe("InvalidModelError");
    expect(parsed.credits).toBe(0);
  });

  it("counts no credits for a run that failed before reaching the model", () => {
    const parsed = parseKiroStream(
      line("runError", { sessionId: null, stage: "init", message: `Session '${SESSION}' not found` }),
    );
    expect(parsed.credits).toBe(0);
    expect(isKiroSessionUnrecoverableError(parsed)).toBe(true);
  });

  it("ignores non-JSON noise", () => {
    expect(parseKiroStream(`warning: something\n${successStream}`).summary).toBe("hola");
  });
});

describe("isKiroAuthRequiredError", () => {
  it("matches a login failure in the error or stderr", () => {
    expect(isKiroAuthRequiredError("error: You are not logged in, please log in with kiro-cli login")).toBe(true);
    expect(isKiroAuthRequiredError("The model is not available")).toBe(false);
  });
});

describe("extractKiroRuntimeEvents", () => {
  it("reports tool names and assistant text", () => {
    expect(extractKiroRuntimeEvents(toolCall)).toEqual([
      { eventType: "tool_call", payload: { toolName: "Read File" } },
    ]);
    expect(extractKiroRuntimeEvents(chunk("hola"))).toEqual([
      { eventType: "assistant", message: "hola", payload: { content: "hola" } },
    ]);
  });
});
