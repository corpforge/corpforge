import { sql, type SQL } from "drizzle-orm";

export function agentPausedOnlyByPersonSql(agent: SQL): SQL {
  return sql`(${agent}.status = 'paused' and case
    when ${agent}.lifecycle_state = 'pausing' and ${agent}.lifecycle_holds = '[]'::jsonb
      then coalesce(${agent}.lifecycle_operation->'pauseCause'->'holds', '[]'::jsonb)
    else ${agent}.lifecycle_holds end = '["manual"]'::jsonb)`;
}
