import type { TranscriptEntry } from "@corpforge/adapter-utils";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function contentText(value: unknown): string {
  const items = Array.isArray(value) ? value : [value];
  return items
    .map((item) => {
      const record = asRecord(item);
      return asString((record.type === "content" ? asRecord(record.content) : record).text);
    })
    .join("");
}

/** Map one `kiro-cli chat --output-format stream-json` line to transcript entries. */
export function parseKiroStdoutLine(line: string, ts: string): TranscriptEntry[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = asRecord(JSON.parse(line));
  } catch {
    return [{ kind: "stdout", ts, text: line }];
  }
  const type = asString(parsed.type);
  const data = asRecord(parsed.data);
  switch (type) {
    case "sessionUpdate": {
      const update = asRecord(data.update);
      switch (asString(update.sessionUpdate)) {
        case "agent_message_chunk": {
          const text = contentText(update.content);
          return text ? [{ kind: "assistant", ts, text, delta: true }] : [];
        }
        case "agent_thought_chunk": {
          const text = contentText(update.content);
          return text ? [{ kind: "thinking", ts, text, delta: true }] : [];
        }
        case "tool_call":
          return [{
            kind: "tool_call",
            ts,
            name: asString(update.title) || asString(update.kind) || "tool",
            input: update.rawInput ?? {},
            toolUseId: asString(update.toolCallId) || undefined,
          }];
        case "tool_call_update": {
          const status = asString(update.status);
          if (status !== "completed" && status !== "failed") return [];
          return [{
            kind: "tool_result",
            ts,
            toolUseId: asString(update.toolCallId) || "tool_result",
            content: contentText(update.content),
            isError: status === "failed",
          }];
        }
        default:
          return [];
      }
    }
    case "runError":
      return [{ kind: "stderr", ts, text: asString(data.message) || "Kiro error" }];
    case "runFinished": {
      const sessionId = asString(data.sessionId);
      return sessionId ? [{ kind: "system", ts, text: `session: ${sessionId}` }] : [];
    }
    case "runStarted":
    case "sandboxStatus":
    case "metadata":
      return [];
    default:
      return [{ kind: "stdout", ts, text: line }];
  }
}
