import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "@corpforge/db";
import { vi } from "vitest";

export function unplugVolumes() {
  const stat = fs.stat.bind(fs);
  let mounted = false;
  let probes = 0;
  vi.spyOn(fs, "stat").mockImplementation((async (...args: Parameters<typeof fs.stat>) => {
    const target = String(args[0]);
    if (target !== path.parse(target).root) return stat(...args);
    probes += 1;
    if (!mounted) throw Object.assign(new Error("ENOENT: volume is absent"), { code: "ENOENT" });
    return stat(...args);
  }) as typeof fs.stat);
  return {
    mount() { mounted = true; },
    waiting: () => vi.waitFor(() => { if (probes < 3) throw new Error("no volume wait yet"); }, { timeout: 10_000 }),
  };
}

export async function openLocksAndTransactions(db: Db) {
  const rows = await db.execute(sql`select
    (select count(*)::int from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
      and xact_start is not null) as transactions,
    (select count(*)::int from pg_locks where locktype = 'advisory'
      and database = (select oid from pg_database where datname = current_database())) as locks`);
  return rows[0] as { transactions: number; locks: number };
}
