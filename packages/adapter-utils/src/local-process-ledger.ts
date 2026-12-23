import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";

export interface EndedLocalProcess {
  pid: number;
  startedAt: Date;
  ownsGroup: boolean;
}

export interface EndedLocalProcesses {
  since: Date;
  processes: EndedLocalProcess[];
}

export interface LocalProcessLedger {
  observe<T>(execute: () => T): T;
  finish(): void;
  invalidate(): void;
  endedProcesses(): EndedLocalProcesses | null;
  onInvalidated(listener: () => void): void;
}

interface LedgerState {
  enteredAt: Date;
  processes: Set<ChildProcess>;
  finished: boolean;
  invalid: boolean;
  listeners: Array<() => void>;
}

const activeLedger = new AsyncLocalStorage<LedgerState>();
const launches = new WeakMap<ChildProcess, { startedAt: Date; ownsGroup: boolean }>();

function processGroupExists(pid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function invalidate(state: LedgerState): void {
  if (state.invalid) return;
  state.invalid = true;
  for (const listener of state.listeners.splice(0)) listener();
}

function addProcess(state: LedgerState, child: ChildProcess): void {
  state.processes.add(child);
  if (state.finished) invalidate(state);
}

channel("child_process").subscribe(message => {
  const child = (message as { process?: unknown }).process;
  if (!(child instanceof ChildProcess)) return;
  const launch = { startedAt: new Date(), ownsGroup: false };
  launches.set(child, launch);
  child.once("spawn", () => { launch.ownsGroup = child.pid !== undefined && processGroupExists(child.pid); });
  const state = activeLedger.getStore();
  if (state) addProcess(state, child);
});

export function recordReusedLocalProcess(child: ChildProcess | undefined): void {
  const state = activeLedger.getStore();
  if (!state) return;
  if (child && launches.has(child)) addProcess(state, child);
  else invalidate(state);
}

export function createLocalProcessLedger(): LocalProcessLedger {
  const state: LedgerState = { enteredAt: new Date(), processes: new Set(), finished: false, invalid: false, listeners: [] };
  return {
    observe: execute => activeLedger.run(state, execute),
    finish: () => { state.finished = true; },
    invalidate: () => invalidate(state),
    endedProcesses: () => {
      if (!state.finished || state.invalid) return null;
      const processes: EndedLocalProcess[] = [];
      for (const child of state.processes) {
        if (child.pid === undefined) continue;
        if (child.exitCode === null && child.signalCode === null) return null;
        processes.push({ pid: child.pid, ...launches.get(child)! });
      }
      return { since: new Date(Math.min(state.enteredAt.getTime(), ...processes.map(ended => ended.startedAt.getTime()))), processes };
    },
    onInvalidated: listener => {
      if (state.invalid) listener();
      else state.listeners.push(listener);
    },
  };
}
