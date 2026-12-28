export interface AwakeClock {
  read(): number;
  suspensions(): number;
}

export function createAwakeClock(options: {
  now?: () => number;
  suspensionGapMs: number;
  suspensionChargeMs: number;
}): AwakeClock {
  const now = options.now ?? Date.now;
  let last = now();
  let awakeMs = 0;
  let suspensions = 0;
  return {
    read() {
      const current = now();
      const gap = Math.max(0, current - last);
      last = current;
      if (gap > options.suspensionGapMs) {
        suspensions += 1;
        awakeMs += options.suspensionChargeMs;
      } else {
        awakeMs += gap;
      }
      return awakeMs;
    },
    suspensions: () => suspensions,
  };
}
