export const MAX_RESTART_ATTEMPTS = 5;
const RESTART_DELAYS_MS = [5_000, 15_000, 45_000, 135_000, 300_000];
const HEALTHY_AFTER_MS = 600_000;

const MEMORY_ERROR_CODES = new Set(["EMBEDDED_POSTGRES_OUT_OF_MEMORY", "ENOMEM", "ERR_MEMORY_ALLOCATION_FAILED"]);
const MEMORY_EXIT_CODES = new Set([0xc0000017, 0xc000012d, 0xe0000008]);
const MEMORY_STDERR = /^(?:# )?Fatal process out of memory|^FATAL ERROR: Committing semi space failed/m;
const UNCLEAR_ERROR_CODES = new Set(["UNKNOWN", "STARTUP_STALLED", "EMBEDDED_POSTGRES_UNCLEAR_FAILURE"]);
const HEAP_LIMIT_STDERR = /^FATAL ERROR: .*JavaScript heap out of memory/m;

export function classifyServerFailure({
  errorCode = null,
  message = null,
  exitCode = null,
  stderr = "",
  databaseWaiting = false,
  databaseError = null,
}) {
  if (databaseError) return "other";
  if (databaseWaiting || MEMORY_ERROR_CODES.has(errorCode) || MEMORY_EXIT_CODES.has(exitCode)) return "memory";
  if (message === "Array buffer allocation failed" || MEMORY_STDERR.test(stderr)) return "memory";
  if (HEAP_LIMIT_STDERR.test(stderr)) return "other";
  return message && !UNCLEAR_ERROR_CODES.has(errorCode) ? "other" : "unclear";
}

export function createRestartPolicy({
  restart,
  onWaiting,
  onGaveUp,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let timer = null;
  let recovering = false;
  let startedAt = null;
  let memoryShortage = false;
  let failures = 0;
  let otherFailures = 0;

  function resetCounters() {
    memoryShortage = false;
    failures = 0;
    otherFailures = 0;
  }

  function scheduleRestart({ cause, ...failure }) {
    if (cause !== "unclear") memoryShortage = cause === "memory";
    otherFailures = memoryShortage ? 0 : otherFailures + 1;
    if (otherFailures > MAX_RESTART_ATTEMPTS) {
      cancel();
      onGaveUp({ cause: "other", ...failure, attempts: MAX_RESTART_ATTEMPTS });
      return;
    }
    recovering = true;
    const delay = RESTART_DELAYS_MS[Math.min(failures, RESTART_DELAYS_MS.length - 1)];
    failures += 1;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      restart();
    }, delay);
    onWaiting({
      cause: memoryShortage ? "memory" : "other",
      ...failure,
      attempt: memoryShortage ? failures : otherFailures,
      nextAttemptAt: now() + delay,
    });
  }

  function cancel() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    recovering = false;
    startedAt = null;
    resetCounters();
  }

  return {
    started() {
      startedAt = now();
    },
    serverExited(failure) {
      if (startedAt !== null && now() - startedAt >= HEALTHY_AFTER_MS) resetCounters();
      startedAt = null;
      scheduleRestart(failure);
    },
    startFailed(failure) {
      startedAt = null;
      if (recovering || failure.cause === "memory") scheduleRestart(failure);
      else onGaveUp({ ...failure, attempts: 0 });
    },
    cancel,
    isRecovering: () => recovering,
  };
}
