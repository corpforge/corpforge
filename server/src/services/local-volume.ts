import fs from "node:fs/promises";
import path from "node:path";

export const LOCAL_VOLUME_WAIT_MS = 30_000;
const LOCAL_VOLUME_POLL_MS = 500;
const LOCAL_VOLUME_OUTAGE_MEMORY_MS = 5 * 60_000;

const outages = new Map<string, number>();

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

async function volumeResponds(root: string, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([fs.stat(root).then(() => true, () => false), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForLocalVolume(value: string): Promise<boolean> {
  const root = path.parse(path.resolve(value)).root;
  for (;;) {
    const known = outages.get(root);
    const startedAt = known !== undefined && Date.now() - known < LOCAL_VOLUME_OUTAGE_MEMORY_MS ? known : Date.now();
    const remainingMs = startedAt + LOCAL_VOLUME_WAIT_MS - Date.now();
    if (await volumeResponds(root, Math.max(LOCAL_VOLUME_POLL_MS, remainingMs))) {
      outages.delete(root);
      return true;
    }
    outages.set(root, startedAt);
    if (startedAt + LOCAL_VOLUME_WAIT_MS <= Date.now()) return false;
    await sleep(LOCAL_VOLUME_POLL_MS);
  }
}

export async function localDirectoryExists(value: string): Promise<boolean> {
  const isDirectory = () => fs.stat(value).then((stats) => stats.isDirectory());
  try {
    return await isDirectory();
  } catch {
    return await waitForLocalVolume(value) && await isDirectory().catch(() => false);
  }
}
