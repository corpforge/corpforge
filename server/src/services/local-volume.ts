import fs from "node:fs/promises";
import path from "node:path";
import { createAwakeClock, type AwakeClock } from "@corpforge/adapter-utils/awake-clock";
import { AWAKE_DEADLINE_SUSPENSION_GAP_MS } from "./awake-deadline.js";

export const LOCAL_VOLUME_WAIT_MS = 30_000;
const LOCAL_VOLUME_POLL_MS = 500;

export type LocalVolumeState = "present" | "absent" | "unresponsive";

const probes = new Map<string, Promise<boolean>>();
const outages = new Map<string, AwakeClock>();
let serverStop = new AbortController();

export function interruptLocalVolumeWaits(reason: Error): void {
  serverStop.abort(reason);
  serverStop = new AbortController();
}

function localVolumeRoot(value: string): string | null {
  return /^[\\/]{2}/.test(value) ? null : path.parse(path.resolve(value)).root;
}

function probeVolume(root: string): Promise<boolean> {
  const inFlight = probes.get(root);
  if (inFlight) return inFlight;
  const probe = fs.stat(root).then(() => true, () => false).finally(() => probes.delete(root));
  probes.set(root, probe);
  return probe;
}

async function pollTurn(stop: AbortSignal, probe?: Promise<boolean>): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort!: () => void;
  const turn = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    timer = setTimeout(onAbort, LOCAL_VOLUME_POLL_MS);
    stop.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await (probe ? Promise.race([probe, turn]) : turn);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", onAbort);
  }
}

async function waitForRoot(root: string, stop: AbortSignal): Promise<LocalVolumeState> {
  for (;;) {
    const responds = await pollTurn(stop, probeVolume(root));
    if (responds) {
      outages.delete(root);
      return "present";
    }
    stop.throwIfAborted();
    const outage = outages.get(root) ?? createAwakeClock({
      suspensionGapMs: AWAKE_DEADLINE_SUSPENSION_GAP_MS, suspensionChargeMs: AWAKE_DEADLINE_SUSPENSION_GAP_MS,
    });
    outages.set(root, outage);
    if (outage.read() >= LOCAL_VOLUME_WAIT_MS) return responds === null ? "unresponsive" : "absent";
    if (responds === false) await pollTurn(stop);
    stop.throwIfAborted();
  }
}

export async function waitForLocalVolumes(
  paths: ReadonlyArray<string | null | undefined>,
  signal?: AbortSignal,
): Promise<LocalVolumeState> {
  const roots = new Set(paths.flatMap((value) => (value ? localVolumeRoot(value) ?? [] : [])));
  const stop = signal ? AbortSignal.any([signal, serverStop.signal]) : serverStop.signal;
  const states = await Promise.all([...roots].map((root) => waitForRoot(root, stop)));
  return states.find((state) => state === "unresponsive") ?? states.find((state) => state === "absent") ?? "present";
}
