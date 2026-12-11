import { describe, expect, it } from "vitest";
import { buildKiroLocalConfig } from "./build-config.js";
import { parseKiroStdoutLine } from "./parse-stdout.js";

const ts = "2026-12-11T00:00:00.000Z";
const update = (value: Record<string, unknown>) =>
  JSON.stringify({ type: "sessionUpdate", data: { sessionId: "sess_1", update: value } });

describe("parseKiroStdoutLine", () => {
  it("streams assistant chunks as deltas", () => {
    expect(
      parseKiroStdoutLine(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ho" } }), ts),
    ).toEqual([{ kind: "assistant", ts, text: "ho", delta: true }]);
  });

  it("maps a tool call and its result", () => {
    expect(
      parseKiroStdoutLine(
        update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read File", rawInput: { path: "a" } }),
        ts,
      ),
    ).toEqual([{ kind: "tool_call", ts, name: "Read File", input: { path: "a" }, toolUseId: "t1" }]);
    expect(
      parseKiroStdoutLine(
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "hola" } }],
        }),
        ts,
      ),
    ).toEqual([{ kind: "tool_result", ts, toolUseId: "t1", content: "hola", isError: false }]);
  });

  it("hides bookkeeping events and keeps plain text", () => {
    expect(parseKiroStdoutLine(update({ sessionUpdate: "session_info_update" }), ts)).toEqual([]);
    expect(parseKiroStdoutLine('{"type":"metadata","data":{}}', ts)).toEqual([]);
    expect(parseKiroStdoutLine("[corpforge] note", ts)).toEqual([{ kind: "stdout", ts, text: "[corpforge] note" }]);
  });

  it("shows run errors", () => {
    expect(parseKiroStdoutLine('{"type":"runError","data":{"message":"boom"}}', ts)).toEqual([
      { kind: "stderr", ts, text: "boom" },
    ]);
  });
});

describe("buildKiroLocalConfig", () => {
  it("defaults to the auto model and keeps the effort", () => {
    const config = buildKiroLocalConfig({ envVars: "", thinkingEffort: "high" } as never);
    expect(config).toMatchObject({ model: "auto", effort: "high" });
  });
});
