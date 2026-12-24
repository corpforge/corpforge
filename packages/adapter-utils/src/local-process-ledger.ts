import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";

export interface LocalProcessLedger {
  observe<T>(execute: () => T): T;
  finish(): void;
  invalidate(): void;
  provesNoLaunch(): boolean;
  onInvalidated(listener: () => void): void;
}

interface LedgerState {
  launches: Set<ChildProcess>;
  finished: boolean;
  invalid: boolean;
  listeners: Array<() => void>;
}

const activeLedger = new AsyncLocalStorage<LedgerState>();

function invalidate(state: LedgerState): void {
  if (state.invalid) return;
  state.invalid = true;
  for (const listener of state.listeners.splice(0)) listener();
}

channel("child_process").subscribe(message => {
  const child = (message as { process?: unknown }).process;
  const state = activeLedger.getStore();
  if (!state || !(child instanceof ChildProcess)) return;
  if (state.finished) invalidate(state);
  else state.launches.add(child);
});

export function recordReusedLocalProcess(): void {
  const state = activeLedger.getStore();
  if (state) invalidate(state);
}

export function createLocalProcessLedger(): LocalProcessLedger {
  const state: LedgerState = { launches: new Set(), finished: false, invalid: false, listeners: [] };
  return {
    observe: execute => activeLedger.run(state, execute),
    finish: () => { state.finished = true; },
    invalidate: () => invalidate(state),
    provesNoLaunch: () => state.finished && !state.invalid && [...state.launches].every(child => child.pid === undefined),
    onInvalidated: listener => {
      if (state.invalid) listener();
      else state.listeners.push(listener);
    },
  };
}
