import { execFile } from "node:child_process";
import {
  asNumber,
  asString,
  parseJson,
  parseObject,
  UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON,
  UNMANAGED_BACKGROUND_TASK_STOP_REASON,
} from "@corpforge/adapter-utils/server-utils";

export const DEFAULT_OPENCODE_BACKGROUND_WAIT_TIMEOUT_SEC = 1800;
const DECLARED_TIMEOUT_SLACK_MS = 60_000;
const OUTPUT_FILE_PATTERN = /Output is streaming to:\s*(.+)/;

type OpenCodeBackgroundShell = {
  id: string;
  pid: number | null;
  command: string;
  outputFile: string | null;
  timeoutMs: number | null;
  startedAtMs: number;
};

export type StoppedOpenCodeBackgroundJob = {
  id: string;
  command: string;
  pid: number | null;
  outputFile: string | null;
  waitedSec: number;
};

export type OpenCodeBackgroundWaitEvidence = {
  kind: "opencode_background_wait_timeout";
  stopped: true;
  stopReason: typeof UNMANAGED_BACKGROUND_TASK_STOP_REASON;
  reason: typeof UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON;
  waitTimeoutSec: number;
  jobs: StoppedOpenCodeBackgroundJob[];
};

type TimerHandle = ReturnType<typeof setTimeout>;

export function resolveOpenCodeBackgroundWaitTimeoutSec(config: Record<string, unknown>): number {
  const value = asNumber(config.backgroundWaitTimeoutSec, DEFAULT_OPENCODE_BACKGROUND_WAIT_TIMEOUT_SEC);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function stopLocalProcessTree(pid: number, graceMs = 5_000): Promise<void> {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, () => resolve());
    });
  }
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        return;
      }
    }
  };
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  signal("SIGTERM");
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (alive()) signal("SIGKILL");
      resolve();
    }, graceMs);
    timer.unref?.();
  });
}

function readShell(event: Record<string, unknown>, nowMs: number): OpenCodeBackgroundShell | null {
  const part = parseObject(event.part);
  const state = parseObject(part.state);
  const metadata = parseObject(state.metadata);
  const nested = parseObject(metadata.metadata);
  const id = asString(nested.shellID, asString(metadata.shellID, "")).trim();
  if (!id) return null;
  const status = asString(nested.status, asString(metadata.status, ""));
  if (status && status !== "running") return null;
  const input = parseObject(state.input);
  const rawPid = nested.pid ?? metadata.pid;
  const pid = typeof rawPid === "number" && Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : null;
  const timeout = input.timeout;
  const timeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : null;
  const outputMatch = OUTPUT_FILE_PATTERN.exec(asString(state.output, ""));
  return {
    id,
    pid,
    command: asString(input.command, "").trim(),
    outputFile: outputMatch?.[1]?.trim() || null,
    timeoutMs,
    startedAtMs: nowMs,
  };
}

export function createOpenCodeBackgroundWaitGuard(opts: {
  waitTimeoutSec: number;
  stopProcess: (pid: number) => Promise<void>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}) {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle));
  const waitTimeoutMs = Math.max(0, opts.waitTimeoutSec) * 1000;
  const shells = new Map<string, OpenCodeBackgroundShell>();
  const stopped: StoppedOpenCodeBackgroundJob[] = [];
  const pendingStops: Promise<void>[] = [];
  let buffer = "";
  let timer: TimerHandle | null = null;

  const disarm = () => {
    if (timer) clearTimer(timer);
    timer = null;
  };

  const stopWaitingJobs = async (jobIds: string[], waitStartedAtMs: number) => {
    const waitedSec = Math.round((now() - waitStartedAtMs) / 1000);
    for (const id of jobIds) {
      const shell = shells.get(id);
      if (!shell?.pid) {
        await opts.onLog(
          "stdout",
          `[corpforge] OpenCode is still waiting for background job ${id} after ${waitedSec}s, but CorpForge does not know its process and cannot stop it.\n`,
        );
        continue;
      }
      await opts.onLog(
        "stdout",
        `[corpforge] OpenCode waited ${waitedSec}s for background job ${id} (${shell.command || "unknown command"}); stopping process ${shell.pid} so the run can finish.${shell.outputFile ? ` Its output is in ${shell.outputFile}.` : ""}\n`,
      );
      await opts.stopProcess(shell.pid);
      stopped.push({ id, command: shell.command, pid: shell.pid, outputFile: shell.outputFile, waitedSec });
      shells.delete(id);
    }
  };

  const arm = (event: Record<string, unknown>) => {
    disarm();
    if (waitTimeoutMs <= 0) return;
    const jobs = Array.isArray(event.jobs) ? event.jobs.map(parseObject) : [];
    const shellIds = jobs
      .filter((job) => asString(job.kind, "") === "shell")
      .map((job) => asString(job.id, "").trim())
      .filter(Boolean);
    if (shellIds.length === 0) return;
    const waitStartedAtMs = now();
    let deadline = 0;
    for (const id of shellIds) {
      const shell = shells.get(id);
      const jobDeadline = shell?.timeoutMs
        ? shell.startedAtMs + shell.timeoutMs + DECLARED_TIMEOUT_SLACK_MS
        : waitStartedAtMs + waitTimeoutMs;
      deadline = Math.max(deadline, jobDeadline);
    }
    timer = setTimer(() => {
      timer = null;
      pendingStops.push(stopWaitingJobs(shellIds, waitStartedAtMs).catch(() => undefined));
    }, Math.max(0, deadline - waitStartedAtMs));
  };

  const consumeLine = (line: string) => {
    const event = parseJson(line.trim());
    if (!event) return;
    const type = asString(event.type, "");
    if (type === "background_wait") {
      arm(event);
      return;
    }
    disarm();
    if (type === "tool_use") {
      const shell = readShell(event, now());
      if (shell) shells.set(shell.id, shell);
    }
  };

  return {
    observe(chunk: string) {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) consumeLine(line);
      if (buffer.length > 0 && parseJson(buffer.trim())) {
        consumeLine(buffer);
        buffer = "";
      }
    },
    async dispose() {
      disarm();
      await Promise.all(pendingStops);
    },
    evidence(): OpenCodeBackgroundWaitEvidence | null {
      if (stopped.length === 0) return null;
      return {
        kind: "opencode_background_wait_timeout",
        stopped: true,
        stopReason: UNMANAGED_BACKGROUND_TASK_STOP_REASON,
        reason: UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON,
        waitTimeoutSec: opts.waitTimeoutSec,
        jobs: [...stopped],
      };
    },
  };
}

export function describeStoppedOpenCodeBackgroundJobs(evidence: OpenCodeBackgroundWaitEvidence): string {
  return evidence.jobs
    .map((job) =>
      `CorpForge stopped background job ${job.id} (${job.command || "unknown command"}) after OpenCode waited ${job.waitedSec}s for it.${job.outputFile ? ` Its output is in ${job.outputFile}.` : ""}`,
    )
    .join("\n");
}
