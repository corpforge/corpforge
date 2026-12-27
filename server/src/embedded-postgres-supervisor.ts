import type { EmbeddedPostgresFailure } from "@corpforge/db";
import type { ExitedPostmaster } from "./embedded-postgres-orphans.js";

export type EmbeddedPostgresExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;

export interface SupervisedEmbeddedPostgres {
  start(): Promise<void>;
  stop(): Promise<void>;
  recentLogs?(): string[];
  process?: { pid?: number; exitCode?: number | null; once(event: "exit", listener: EmbeddedPostgresExitListener): unknown };
}

export interface EmbeddedPostgresSupervisor {
  current(): SupervisedEmbeddedPostgres;
  shutdown(): Promise<void>;
  waitForRecovery(): Promise<void>;
}

export type EmbeddedPostgresMemoryWait = { attempt: number; delayMs: number; nextAttemptAt: number };

type Options = {
  initialInstance: SupervisedEmbeddedPostgres;
  createInstance: () => SupervisedEmbeddedPostgres;
  stopOrphans?: (postmasters: ExitedPostmaster[]) => Promise<unknown>;
  onOrphanCleanupFailed?: (error: unknown, postmasterPids: number[]) => void;
  beforeRestart?: (attempt: number) => Promise<void> | void;
  classifyFailure?: (input: { error: unknown; logs: string[]; exitCode: number | null; wasReady: boolean }) => EmbeddedPostgresFailure;
  restartDelaysMs?: number[];
  memoryRetryDelaysMs?: number[];
  stableAfterMs?: number;
  onUnexpectedExit?: EmbeddedPostgresExitListener;
  onRestartAttemptFailed?: (error: unknown, attempt: number) => void;
  onWaitingForMemory?: (wait: EmbeddedPostgresMemoryWait) => void;
  onRestarted?: (attempt: number) => void;
  onRecoveryExhausted?: (error: unknown) => void;
};

export function createEmbeddedPostgresSupervisor(options: Options): EmbeddedPostgresSupervisor {
  const restartDelaysMs = options.restartDelaysMs ?? [0, 250, 1_000];
  const memoryRetryDelaysMs = options.memoryRetryDelaysMs ?? [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000];
  const stableAfterMs = options.stableAfterMs ?? 60_000;
  let activeInstance = options.initialInstance;
  let activeInstanceExited = false;
  let shuttingDown = false;
  let recoveryPromise: Promise<void> | null = null;
  let cancelWait: (() => void) | null = null;
  let restartedAt: number | null = null;
  let memoryShortage = false;
  let memoryFailures = 0;
  let otherFailures = 0;
  const exitedPostmasters = new Map<number, number>();

  const wait = (milliseconds: number) => new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      cancelWait = null;
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    cancelWait = finish;
  });

  const classify = (instance: SupervisedEmbeddedPostgres | null, error: unknown, wasReady = false): EmbeddedPostgresFailure =>
    options.classifyFailure?.({
      error,
      logs: instance?.recentLogs?.() ?? [],
      exitCode: instance?.process?.exitCode ?? null,
      wasReady,
    }) ?? "other";

  const nextDelay = (failure: EmbeddedPostgresFailure): number | null => {
    if (failure !== "unclear") memoryShortage = failure === "out_of_memory";
    if (memoryShortage) {
      otherFailures = 0;
      memoryFailures += 1;
      return memoryRetryDelaysMs[Math.min(memoryFailures, memoryRetryDelaysMs.length) - 1] ?? 0;
    }
    otherFailures += 1;
    return restartDelaysMs[otherFailures] ?? null;
  };

  const reportMemoryWait = (attempt: number, delayMs: number | null) => {
    if (!memoryShortage || delayMs === null) return;
    options.onWaitingForMemory?.({ attempt, delayMs, nextAttemptAt: Date.now() + delayMs });
  };

  const rememberExited = (instance: SupervisedEmbeddedPostgres | null) => {
    const pid = instance?.process?.pid;
    if (options.stopOrphans && pid !== undefined) exitedPostmasters.set(pid, Date.now());
  };

  const stopOrphans = async () => {
    if (exitedPostmasters.size === 0) return;
    const postmasters = [...exitedPostmasters].map(([pid, exitedAt]) => ({ pid, exitedAt }));
    try {
      await options.stopOrphans?.(postmasters);
      exitedPostmasters.clear();
    } catch (error) {
      options.onOrphanCleanupFailed?.(error, postmasters.map(({ pid }) => pid));
    }
  };

  const recover = async (exited: SupervisedEmbeddedPostgres) => {
    const exitFailure = classify(exited, undefined, true);
    let delayMs: number | null = restartDelaysMs[0] ?? null;
    let lastError: unknown = new Error("Embedded PostgreSQL exited unexpectedly");
    let attempt = 0;
    if (restartedAt !== null && Date.now() - restartedAt < stableAfterMs) {
      delayMs = nextDelay(exitFailure);
      reportMemoryWait(attempt, delayMs);
    } else {
      memoryFailures = 0;
      otherFailures = 0;
      memoryShortage = exitFailure === "out_of_memory";
    }
    while (delayMs !== null) {
      if (delayMs > 0 && !shuttingDown) await wait(delayMs);
      if (shuttingDown) return;
      attempt += 1;
      let replacement: SupervisedEmbeddedPostgres | null = null;
      try {
        await stopOrphans();
        if (shuttingDown) return;
        await options.beforeRestart?.(attempt);
        if (shuttingDown) return;
        replacement = options.createInstance();
        await replacement.start();
        if (shuttingDown) {
          await replacement.stop();
          return;
        }
        activeInstance = replacement;
        activeInstanceExited = false;
        restartedAt = Date.now();
        exitedPostmasters.clear();
        monitor(replacement);
        options.onRestarted?.(attempt);
        return;
      } catch (error) {
        lastError = error;
        rememberExited(replacement);
        options.onRestartAttemptFailed?.(error, attempt);
        delayMs = nextDelay(classify(replacement, error));
        if (!shuttingDown) reportMemoryWait(attempt, delayMs);
      }
    }
    if (!shuttingDown) options.onRecoveryExhausted?.(lastError);
  };

  const monitor = (instance: SupervisedEmbeddedPostgres) => {
    const child = instance.process;
    if (!child) {
      options.onRecoveryExhausted?.(new Error("Embedded PostgreSQL started without a child process to monitor"));
      return;
    }
    child.once("exit", (code, signal) => {
      if (activeInstance !== instance) return;
      activeInstanceExited = true;
      rememberExited(instance);
      if (shuttingDown) return;
      options.onUnexpectedExit?.(code, signal);
      recoveryPromise = recover(instance).finally(() => { recoveryPromise = null; });
    });
  };

  monitor(activeInstance);
  return {
    current: () => activeInstance,
    waitForRecovery: async () => { await recoveryPromise; },
    shutdown: async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      cancelWait?.();
      await recoveryPromise;
      if (!activeInstanceExited) await activeInstance.stop();
    },
  };
}
