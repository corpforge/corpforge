import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";

type ObservedProcess = Pick<ChildProcess, "pid" | "exitCode">;

export interface LocalProcessLedger {
  observe<T>(execute: () => T): T;
  noProcessRemains(): boolean;
}

interface LedgerState {
  processes: Set<ObservedProcess>;
  unidentified: boolean;
}

const activeLedger = new AsyncLocalStorage<LedgerState>();

channel("child_process").subscribe(message => {
  const child = (message as { process?: unknown }).process;
  if (child instanceof ChildProcess) activeLedger.getStore()?.processes.add(child);
});

function processGroupGone(pid: number): boolean {
  if (process.platform === "win32") return true;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function recordReusedLocalProcess(child: ObservedProcess | undefined): void {
  const ledger = activeLedger.getStore();
  if (!ledger) return;
  if (child) ledger.processes.add(child);
  else ledger.unidentified = true;
}

export function createLocalProcessLedger(): LocalProcessLedger {
  const state: LedgerState = { processes: new Set(), unidentified: false };
  return {
    observe: execute => activeLedger.run(state, execute),
    noProcessRemains: () => !state.unidentified && [...state.processes].every(child =>
      child.pid === undefined || (child.exitCode !== null && processGroupGone(child.pid))),
  };
}
