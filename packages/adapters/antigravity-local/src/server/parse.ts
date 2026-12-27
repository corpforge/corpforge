import { isProviderNetworkFailure } from "@corpforge/adapter-utils/provider-network-failure";
import type { UsageSummary } from "@corpforge/adapter-utils";
import { asNumber, asString, parseJson, parseObject } from "@corpforge/adapter-utils/server-utils";

export interface ParsedAntigravityToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface ParsedAntigravityToolResult {
  toolCallId: string;
  content: string;
  isError: boolean;
}

function stepIdentity(step: Record<string, unknown>): string {
  return `${asString(step.conversation_id, "")}:${asNumber(step.step_index, -1)}`;
}

export interface ParsedAntigravityStream {
  sessionId: string | null;
  summary: string;
  toolCalls: ParsedAntigravityToolCall[];
  toolResults: ParsedAntigravityToolResult[];
  errorMessage: string | null;
}

export function createAntigravityUsageCounter(): { push: (line: string) => void; total: () => UsageSummary } {
  const steps = new Map<string, UsageSummary>();
  return {
    push(line) {
      const event = parseJson(line.trim());
      if (event?.event !== "step_update") return;
      const step = parseObject(event.step_update);
      if (step.step_type !== "agent_response" || step.state !== "DONE" || !step.usage) return;
      const usage = parseObject(step.usage);
      steps.set(stepIdentity(step), {
        inputTokens: asNumber(usage.input_tokens, 0),
        cachedInputTokens: asNumber(usage.cache_read_tokens, 0),
        outputTokens: asNumber(usage.output_tokens, 0),
      });
    },
    total() {
      const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      for (const step of steps.values()) {
        usage.inputTokens += step.inputTokens;
        usage.cachedInputTokens += step.cachedInputTokens ?? 0;
        usage.outputTokens += step.outputTokens;
      }
      return usage;
    },
  };
}

export function parseAntigravityStream(stdout: string): ParsedAntigravityStream {
  let sessionId: string | null = null;
  let response = "";
  let segment = "";
  let lastSegment = "";
  let errorMessage: string | null = null;
  const toolCalls = new Map<string, ParsedAntigravityToolCall>();
  const toolResults = new Map<string, ParsedAntigravityToolResult>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const event = parseJson(rawLine.trim());
    if (!event) continue;
    const kind = asString(event.event, "");

    if (kind === "init") {
      sessionId = asString(event.conversation_id, "").trim() || sessionId;
      continue;
    }

    if (kind === "result") {
      const result = parseObject(event.result);
      sessionId = asString(result.conversation_id, "").trim() || sessionId;
      response = asString(result.response, "");
      const error = asString(result.error, "").trim();
      errorMessage = asString(result.status, "") === "SUCCESS" ? null : error || "Antigravity run failed";
      continue;
    }

    if (kind !== "step_update") continue;
    const step = parseObject(event.step_update);
    const stepType = asString(step.step_type, "");
    const state = asString(step.state, "");
    const stepId = stepIdentity(step);

    if (stepType === "agent_response") {
      segment += asString(step.text_delta, "");
      continue;
    }

    if (stepType === "tool") {
      if (segment.trim()) lastSegment = segment;
      segment = "";
      const info = parseObject(step.tool_info);
      toolCalls.set(stepId, {
        id: stepId,
        name: asString(step.tool_name, "") || asString(info.name, "") || "tool",
        arguments: info.parameters ?? {},
      });
      if (state === "DONE" || state === "ERROR") {
        toolResults.set(stepId, {
          toolCallId: stepId,
          content: asString(info.output, "") || asString(parseObject(info.error).message, ""),
          isError: state === "ERROR",
        });
      }
    }
  }

  return {
    sessionId,
    summary: response.trim() || segment.trim() || lastSegment.trim(),
    toolCalls: [...toolCalls.values()],
    toolResults: [...toolResults.values()],
    errorMessage,
  };
}

export interface AntigravityRuntimeEvent {
  eventType: string;
  message?: string;
  payload?: Record<string, unknown>;
}

export function extractAntigravityRuntimeEvents(line: string): AntigravityRuntimeEvent[] {
  const event = parseJson(line);
  if (!event || event.event !== "step_update") return [];
  const step = parseObject(event.step_update);
  if (step.step_type === "agent_response") {
    const content = asString(step.text_delta, "");
    return content ? [{ eventType: "assistant", message: content, payload: { content } }] : [];
  }
  if (step.step_type === "tool" && step.state === "ACTIVE") {
    return [{ eventType: "tool_call", payload: { toolName: asString(step.tool_name, "") || "tool" } }];
  }
  return [];
}

export function isAntigravitySessionUnrecoverableError(parsed: ParsedAntigravityStream, stderr: string): boolean {
  return /\bconversation "[^"]*" not found/i.test(`${parsed.errorMessage ?? ""}\n${stderr}`);
}

export function isAntigravityAuthRequiredError(text: string): boolean {
  return /authentication\s+(?:required|failed|timed\s+out)|not\s+signed\s+in|run\s+\S*agy\S*\s+login|\bUNAUTHENTICATED\b/i.test(text);
}

const ANTIGRAVITY_PROVIDER_RE = /\bcloudcode-pa(?:\.sandbox)?\.googleapis\.com\b|\boauth2\.googleapis\.com\b/i;

const SIGN_IN_NETWORK_RE =
  /\bdial (?:tcp|udp)\b|\bproxyconnect\b|\bconnectex:|\bwsarecv:|\bTLS handshake timeout\b|\bcontext deadline exceeded\b/i;

export function isAntigravitySignInNetworkError(text: string): boolean {
  return isProviderNetworkFailure(text) || SIGN_IN_NETWORK_RE.test(text);
}

export function isAntigravityNetworkError(text: string): boolean {
  return isProviderNetworkFailure(text, ANTIGRAVITY_PROVIDER_RE);
}
