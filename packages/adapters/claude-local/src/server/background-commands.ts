import type { AcpxEngineExecutorOptions } from "@corpforge/adapter-utils/acpx-engine/execute";
import type { AcpxBackgroundCommandUpdate } from "@corpforge/adapter-utils/acpx-engine/background-commands";
import { asString, parseObject } from "@corpforge/adapter-utils/server-utils";

type RuntimeEvent = Parameters<NonNullable<AcpxEngineExecutorOptions["readBackgroundCommandUpdate"]>>[0];

export const CLAUDE_MAX_COMMAND_TIMEOUT_MS = 2_147_483_647;

export const CLAUDE_BACKGROUND_LAUNCH_ENV: Record<string, string> = {
  BASH_MAX_TIMEOUT_MS: String(CLAUDE_MAX_COMMAND_TIMEOUT_MS),
  CORPFORGE_ACP_HOLD_BACKGROUND_COMMANDS: "1",
};

export const CLAUDE_BACKGROUND_COMMANDS_NOTE = [
  "## Background commands",
  "",
  "If you end your turn while a background command is still running, this run stays open until the command ends, and you then receive its result here.",
  `- Set the command's \`timeout\` (milliseconds, up to ${CLAUDE_MAX_COMMAND_TIMEOUT_MS}) to the longest time it can need. Without one, it is stopped after 30 minutes.`,
  "- Before you end your turn, stop every process that never ends by itself, such as a development server or a file watcher.",
].join("\n");

const STATES = new Set(["running", "waiting", "finished", "stopped"]);
const STOP_CAUSES = new Set(["time_limit", "provider", "cancelled", "turn_failed"]);

const duration = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export function readClaudeBackgroundCommandUpdate(event: RuntimeEvent): AcpxBackgroundCommandUpdate | null {
  if (event.type !== "status" || event.tag !== "session_info_update") return null;
  const update = parseObject(parseObject(parseObject(event._meta).corpforge).backgroundCommand);
  const id = asString(update.id, "");
  const state = asString(update.state, "");
  if (!id || !STATES.has(state)) return null;
  const stopCause = asString(update.stopCause, "");
  return {
    id,
    state: state as AcpxBackgroundCommandUpdate["state"],
    command: asString(update.command, id),
    elapsedMs: duration(update.elapsedMs),
    remainingMs: Math.min(CLAUDE_MAX_COMMAND_TIMEOUT_MS, duration(update.remainingMs)),
    ...(typeof update.outputFile === "string" ? { outputFile: update.outputFile } : {}),
    ...(typeof update.outputTail === "string" ? { outputTail: update.outputTail } : {}),
    ...(STOP_CAUSES.has(stopCause) ? { stopCause: stopCause as AcpxBackgroundCommandUpdate["stopCause"] } : {}),
  };
}

export function isClaudeCommandToolCall(event: RuntimeEvent): boolean {
  return event.type === "tool_call" && (event.kind === "execute" || event.title === "PowerShell");
}

export function readClaudeDeclaredToolTimeoutMs(event: RuntimeEvent): number | null {
  if (event.type !== "tool_call" || (event.kind !== undefined && event.kind !== "execute")) return null;
  const input = parseObject(event.rawInput);
  if (typeof input.command !== "string" || input.run_in_background === true) return null;
  const timeout = duration(input.timeout);
  return timeout ? Math.min(CLAUDE_MAX_COMMAND_TIMEOUT_MS, timeout) : null;
}
