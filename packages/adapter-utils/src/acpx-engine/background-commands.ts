import fs from "node:fs/promises";
import type { AdapterExecutionContext } from "../types.js";
import {
  renderUntrustedRunData,
  UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON,
  UNMANAGED_BACKGROUND_TASK_STOP_REASON,
} from "../server-utils.js";

export const ACPX_BACKGROUND_WAIT_LOG_INTERVAL_MS = 3 * 60_000;
export const ACPX_BACKGROUND_WAIT_GRACE_MS = 2 * 60_000;
const OUTPUT_TAIL_CHARS = 4_000;
const SUMMARY_TAIL_CHARS = 500;
const READ_TAIL_BYTES = 16_384;
const LOGGED_COMMAND_CHARS = 300;

export interface AcpxBackgroundCommandUpdate {
  id: string;
  state: "running" | "waiting" | "finished" | "stopped";
  command: string;
  elapsedMs: number;
  remainingMs: number;
  outputFile?: string;
  outputTail?: string;
  stopCause?: "time_limit" | "provider" | "cancelled" | "turn_failed";
}

export type AcpxBackgroundCommandStopCause =
  | "time_limit"
  | "provider"
  | "run_stopped"
  | "run_timeout"
  | "tool_stalled"
  | "channel_lost"
  | "turn_failed"
  | "session_closed";

export interface StoppedAcpxBackgroundCommand {
  id: string;
  command: string;
  pid: null;
  outputFile: string | null;
  outputTail: string | null;
  waitedSec: number;
  cause: AcpxBackgroundCommandStopCause;
  causeDetail: string;
}

export interface AcpxBackgroundCommandEvidence {
  kind: "acp_background_command_stopped";
  stopped: true;
  stopReason: typeof UNMANAGED_BACKGROUND_TASK_STOP_REASON;
  reason: typeof UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON;
  jobs: StoppedAcpxBackgroundCommand[];
}

export interface AcpxTurnCut {
  cause: Exclude<AcpxBackgroundCommandStopCause, "time_limit" | "provider">;
  detail: string;
}

interface TrackedCommand extends AcpxBackgroundCommandUpdate {
  startedAt: number;
  deadlineAt: number;
}

async function readLocalTail(filePath: string): Promise<string | null> {
  const file = await fs.open(filePath, "r").catch(() => null);
  if (!file) return null;
  try {
    const { size } = await file.stat();
    const length = Math.min(size, READ_TAIL_BYTES);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await file.close().catch(() => {});
  }
}

const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > LOGGED_COMMAND_CHARS ? `${line.slice(0, LOGGED_COMMAND_CHARS)}…` : line;
};

export function createAcpxBackgroundCommandTracker(input: {
  onLog: AdapterExecutionContext["onLog"];
  redact: (text: string) => string;
  readLocalOutput: boolean;
  now?: () => number;
  logIntervalMs?: number;
}) {
  const now = input.now ?? Date.now;
  const commands = new Map<string, TrackedCommand>();
  const stopped: TrackedCommand[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;

  const log = (line: string) => void input.onLog("stdout", `[corpforge] ${line}\n`).catch(() => {});
  const describe = (command: TrackedCommand) =>
    `background command "${oneLine(input.redact(command.command))}" until ${new Date(command.deadlineAt).toISOString()}`;
  const awaited = () => [...commands.values()].filter((command) => command.state === "waiting");

  const dispose = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const logAwaited = () => {
    for (const command of awaited()) {
      if (now() < command.deadlineAt + ACPX_BACKGROUND_WAIT_GRACE_MS) log(`Still waiting for ${describe(command)}.`);
    }
  };

  return {
    observe(update: AcpxBackgroundCommandUpdate) {
      const previous = commands.get(update.id);
      const command: TrackedCommand = {
        ...previous,
        ...update,
        state: update.state === "running" && previous ? previous.state : update.state,
        startedAt: previous?.startedAt ?? now() - update.elapsedMs,
        deadlineAt: previous?.deadlineAt ?? now() + update.remainingMs,
      };
      if (update.state === "finished") {
        commands.delete(update.id);
        if (previous?.state === "waiting") log(`Background command "${oneLine(input.redact(command.command))}" ended.`);
      } else if (update.state === "stopped") {
        commands.delete(update.id);
        stopped.push({ ...command, elapsedMs: now() - command.startedAt });
      } else {
        commands.set(update.id, command);
        if (update.state === "waiting" && previous?.state !== "waiting") log(`Waiting for ${describe(command)}.`);
      }
      if (awaited().length === 0) dispose();
      else if (!timer) {
        timer = setInterval(logAwaited, input.logIntervalMs ?? ACPX_BACKGROUND_WAIT_LOG_INTERVAL_MS);
        timer.unref?.();
      }
    },
    dispose,
    async evidence(cut: AcpxTurnCut): Promise<AcpxBackgroundCommandEvidence | null> {
      dispose();
      const left = [...commands.values()].map((command) => ({ ...command, elapsedMs: now() - command.startedAt }));
      const jobs = await Promise.all([...stopped, ...left].map(async (command): Promise<StoppedAcpxBackgroundCommand> => {
        const ownCause = command.stopCause === "time_limit" || command.stopCause === "provider" ? command.stopCause : null;
        const raw = command.outputTail
          ?? (input.readLocalOutput && command.outputFile ? await readLocalTail(command.outputFile) : null);
        return {
          id: command.id,
          command: input.redact(command.command),
          pid: null,
          outputFile: command.outputFile ?? null,
          outputTail: raw ? input.redact(raw).slice(-OUTPUT_TAIL_CHARS).trim() || null : null,
          waitedSec: Math.max(0, Math.round(command.elapsedMs / 1000)),
          cause: ownCause ?? cut.cause,
          causeDetail: ownCause === "time_limit"
            ? "The command reached its time limit."
            : ownCause === "provider"
              ? "The agent runtime stopped the command."
              : input.redact(cut.detail),
        };
      }));
      if (jobs.length === 0) return null;
      return {
        kind: "acp_background_command_stopped",
        stopped: true,
        stopReason: UNMANAGED_BACKGROUND_TASK_STOP_REASON,
        reason: UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON,
        jobs,
      };
    },
  };
}

export function describeStoppedAcpxBackgroundCommands(evidence: AcpxBackgroundCommandEvidence): string {
  return renderUntrustedRunData(
    "Background commands from your previous turn were stopped before they finished. The following JSON has each command, the cause, and the end of its output (null if it left no readable output).",
    {
      stoppedBackgroundCommands: evidence.jobs.map((job) => ({
        command: oneLine(job.command),
        stoppedAfterSec: job.waitedSec,
        cause: job.cause,
        causeDetail: job.causeDetail,
        outputTail: job.outputTail,
      })),
    },
  );
}

export function summarizeStoppedAcpxBackgroundCommands(evidence: AcpxBackgroundCommandEvidence): string {
  return evidence.jobs.map((job) => {
    const tail = job.outputTail?.slice(-SUMMARY_TAIL_CHARS).trim();
    return `The background command \`${oneLine(job.command)}\` was stopped after ${job.waitedSec}s, before it finished. Cause: ${job.causeDetail} `
      + (tail ? `The end of its output:\n\n\`\`\`text\n${tail.replaceAll("```", "'''")}\n\`\`\`` : "It left no readable output.");
  }).join("\n\n");
}
