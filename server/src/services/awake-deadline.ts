import { createAwakeClock } from "@corpforge/adapter-utils/awake-clock";

export const AWAKE_DEADLINE_TICK_MS = 5_000;
export const AWAKE_DEADLINE_SUSPENSION_GAP_MS = 10_000;

export interface AwakeDeadline {
  elapsedMs(): number;
  remainingMs(): number;
  expireAfter(budgetMs: number, fromElapsedMs?: number): void;
  stop(): void;
}

export function createAwakeDeadline(input: {
  onExpired: (lateMs: number) => void;
  onResumed: () => void;
}): AwakeDeadline {
  const clock = createAwakeClock({
    suspensionGapMs: AWAKE_DEADLINE_SUSPENSION_GAP_MS,
    suspensionChargeMs: AWAKE_DEADLINE_SUSPENSION_GAP_MS,
  });
  let dueAt = 0;
  let handledSuspensions = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remainingMs = () => Math.max(0, dueAt - clock.read());
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(tick, Math.min(AWAKE_DEADLINE_TICK_MS, remainingMs()));
    timer.unref?.();
  };
  const tick = () => {
    const elapsed = clock.read();
    if (elapsed >= dueAt) {
      input.onExpired(elapsed - dueAt);
      return;
    }
    arm();
    if (clock.suspensions() === handledSuspensions) return;
    handledSuspensions = clock.suspensions();
    input.onResumed();
  };
  return {
    elapsedMs: () => clock.read(),
    remainingMs,
    expireAfter(budgetMs, fromElapsedMs = clock.read()) {
      dueAt = Math.max(dueAt, fromElapsedMs + Math.max(0, Math.round(budgetMs)));
      arm();
    },
    stop: () => clearTimeout(timer),
  };
}
