import { isProviderNetworkFailure } from "@corpforge/adapter-utils/provider-network-failure";
import { asString, parseJson, parseObject } from "@corpforge/adapter-utils/server-utils";

export interface ParsedKiroToolCall {
  id: string | null;
  name: string;
  arguments: unknown;
}

export interface ParsedKiroToolResult {
  toolCallId: string | null;
  content: string;
  isError: boolean;
}

export interface ParsedKiroStream {
  sessionId: string | null;
  summary: string;
  toolCalls: ParsedKiroToolCall[];
  toolResults: ParsedKiroToolResult[];
  /** Credits this run used, or null when Kiro never sent a usage receipt. */
  credits: number | null;
  errorMessage: string | null;
  errorType: string | null;
  /** `init` (before the model was called) or `prompt`. */
  errorStage: string | null;
}

function contentText(value: unknown): string {
  const items = Array.isArray(value) ? value : [value];
  return items
    .map((item) => {
      const record = parseObject(item);
      const inner = record.type === "content" ? parseObject(record.content) : record;
      return asString(inner.text, "");
    })
    .join("");
}

/**
 * Parse `kiro-cli chat --output-format stream-json` stdout.
 *
 * One `{type, data}` object per line: `runStarted`, `sessionUpdate` (ACP
 * session updates), `metadata` (per-turn credit usage), then `runFinished` or
 * `runError`.
 */
export function parseKiroStream(stdout: string): ParsedKiroStream {
  let sessionId: string | null = null;
  let finalText = "";
  let segment = "";
  let lastSegment = "";
  let credits: number | null = null;
  let errorMessage: string | null = null;
  let errorType: string | null = null;
  let errorStage: string | null = null;
  const toolCalls: ParsedKiroToolCall[] = [];
  const toolResults: ParsedKiroToolResult[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const event = parseJson(rawLine.trim());
    if (!event) continue;
    const type = asString(event.type, "");
    const data = parseObject(event.data);
    sessionId = asString(data.sessionId, "").trim() || sessionId;

    if (type === "sessionUpdate") {
      const update = parseObject(data.update);
      const kind = asString(update.sessionUpdate, "");
      if (kind === "agent_message_chunk") {
        segment += contentText(update.content);
      } else if (kind === "tool_call") {
        if (segment.trim()) lastSegment = segment;
        segment = "";
        toolCalls.push({
          id: asString(update.toolCallId, "") || null,
          name: asString(update.title, "") || asString(update.kind, "") || "tool",
          arguments: update.rawInput ?? {},
        });
      } else if (kind === "tool_call_update") {
        const status = asString(update.status, "");
        if (status !== "completed" && status !== "failed") continue;
        toolResults.push({
          toolCallId: asString(update.toolCallId, "") || null,
          content: contentText(update.content),
          isError: status === "failed",
        });
      }
      continue;
    }

    if (type === "metadata") {
      // `meteringUsage` covers this turn only. The `session_usage` update is
      // cumulative for the session and would double count resumed runs.
      const metering = Array.isArray(data.meteringUsage) ? data.meteringUsage : [];
      credits = metering.reduce<number>((total, item) => {
        const record = parseObject(item);
        const value = record.value;
        return record.unit === "credit" && typeof value === "number" && Number.isFinite(value) && value > 0
          ? total + value
          : total;
      }, credits ?? 0);
      continue;
    }

    if (type === "runFinished") {
      finalText = asString(data.finalText, "");
      continue;
    }

    if (type === "runError") {
      errorMessage = asString(data.message, "").trim() || "Kiro run failed";
      errorType = asString(data.errorType, "") || null;
      errorStage = asString(data.stage, "") || null;
    }
  }

  // A run that failed while starting never reached the model.
  if (errorStage === "init" && credits === null) credits = 0;

  return {
    sessionId,
    summary: finalText.trim() || segment.trim() || lastSegment.trim(),
    toolCalls,
    toolResults,
    credits,
    errorMessage,
    errorType,
    errorStage,
  };
}

export interface KiroRuntimeEvent {
  eventType: string;
  message?: string;
  payload?: Record<string, unknown>;
}

/** Map one stream line to the live events behind the task activity indicator. */
export function extractKiroRuntimeEvents(line: string): KiroRuntimeEvent[] {
  const event = parseJson(line);
  if (!event || event.type !== "sessionUpdate") return [];
  const update = parseObject(parseObject(event.data).update);
  const kind = asString(update.sessionUpdate, "");
  if (kind === "agent_message_chunk") {
    const content = contentText(update.content);
    return content.trim() ? [{ eventType: "assistant", message: content, payload: { content } }] : [];
  }
  if (kind === "tool_call") {
    const toolName = asString(update.title, "") || asString(update.kind, "") || "tool";
    return [{ eventType: "tool_call", payload: { toolName } }];
  }
  return [];
}

export function isKiroSessionUnrecoverableError(parsed: ParsedKiroStream): boolean {
  return parsed.errorStage === "init" && /session\b.*\bnot found|load_session/i.test(parsed.errorMessage ?? "");
}

/** Only pass error text or stderr here: model output can mention logging in. */
export function isKiroAuthRequiredError(text: string): boolean {
  return /not\s+(?:logged\s+in|authenticated)|kiro-cli\s+login|unauthorized|authentication\s+(?:required|failed)|invalid\s+(?:api[_ ]?key|bearer\s+token)|AccessDenied|ExpiredToken|token\s+(?:has\s+)?expired/i.test(
    text,
  );
}

const KIRO_PROVIDER_RE = /\bdispatch failure\b|\b(?:q|codewhisperer)\.[a-z0-9-]+\.amazonaws\.com\b|\bkiro\.dev\b/i;

export function isKiroNetworkError(text: string, errorType: string | null = null): boolean {
  return errorType === "ClientNetworkError" || isProviderNetworkFailure(text, KIRO_PROVIDER_RE);
}
