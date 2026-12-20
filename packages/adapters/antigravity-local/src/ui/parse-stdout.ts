import type { TranscriptEntry } from "@corpforge/adapter-utils";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function parseAntigravityStdoutLine(line: string, ts: string): TranscriptEntry[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = asRecord(JSON.parse(line));
  } catch {
    return [{ kind: "stdout", ts, text: line }];
  }
  switch (asString(parsed.event)) {
    case "init": {
      const sessionId = asString(parsed.conversation_id);
      const model = asString(asRecord(parsed.init).model);
      return sessionId ? [{ kind: "init", ts, model, sessionId }] : [];
    }
    case "step_update": {
      const step = asRecord(parsed.step_update);
      const stepType = asString(step.step_type);
      const state = asString(step.state);
      if (stepType === "agent_response") {
        const text = asString(step.text_delta);
        return text ? [{ kind: "assistant", ts, text, delta: true }] : [];
      }
      if (stepType !== "tool") return [];
      const info = asRecord(step.tool_info);
      const toolUseId = `${asString(step.conversation_id)}:${String(step.step_index)}`;
      if (state === "ACTIVE") {
        return [{
          kind: "tool_call",
          ts,
          name: asString(step.tool_name) || asString(info.name) || "tool",
          input: info.parameters ?? {},
          toolUseId,
        }];
      }
      if (state !== "DONE" && state !== "ERROR") return [];
      return [{
        kind: "tool_result",
        ts,
        toolUseId,
        content: asString(info.output) || asString(asRecord(info.error).message),
        isError: state === "ERROR",
      }];
    }
    case "result": {
      const result = asRecord(parsed.result);
      return asString(result.status) === "SUCCESS"
        ? []
        : [{ kind: "stderr", ts, text: asString(result.error) || "Antigravity error" }];
    }
    default:
      return [{ kind: "stdout", ts, text: line }];
  }
}
