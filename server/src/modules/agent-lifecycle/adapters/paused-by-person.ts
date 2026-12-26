import { sql, type SQL } from "drizzle-orm";

export function agentPausedByPersonSql(agent: SQL): SQL {
  return sql`(${agent}.status = 'paused' and (${agent}.lifecycle_holds ? 'manual'
    or (${agent}.lifecycle_state = 'pausing' and ${agent}.lifecycle_holds = '[]'::jsonb
      and coalesce(${agent}.lifecycle_operation->'pauseCause'->'holds', '[]'::jsonb) ? 'manual')))`;
}
