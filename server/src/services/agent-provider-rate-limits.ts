import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@corpforge/db";
import { agentRuntimeState, agents } from "@corpforge/db";
import {
  PROVIDER_RATE_LIMITS_STATE_KEY,
  mergeProviderRateLimitSnapshots,
  providerRateLimitSnapshotFromNotice,
  readProviderRateLimits,
} from "@corpforge/shared";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { publishLiveEvent } from "./live-events.js";

/**
 * Keep the latest provider rate-limit snapshot an agent's harness reported.
 * The snapshot is account data the harness observed while running this agent;
 * it lives in the agent's company-scoped runtime state and never drives
 * execution (the provider-limit wait reads typed run failures instead).
 *
 * Safe to repeat: replaying the same notice merges to the same snapshot.
 * Returns true when the stored snapshot changed.
 */
export async function recordAgentProviderRateLimits(
  db: Db,
  binding: { companyId: string; agentId: string },
  event: { eventType: string; payload: Record<string, unknown> },
): Promise<boolean> {
  const next = providerRateLimitSnapshotFromNotice(event.eventType, event.payload);
  if (!next) return false;
  const changed = await db.transaction(async (tx) => {
    const agent = await tx
      .select({ adapterType: agents.adapterType })
      .from(agents)
      .where(and(eq(agents.id, binding.agentId), eq(agents.companyId, binding.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!agent) return false;
    await tx
      .insert(agentRuntimeState)
      .values({ agentId: binding.agentId, companyId: binding.companyId, adapterType: agent.adapterType, stateJson: {} })
      .onConflictDoNothing({ target: agentRuntimeState.agentId });
    // Lock the row so concurrent runs merge in order instead of overwriting.
    const existing = await tx
      .select({ stateJson: agentRuntimeState.stateJson })
      .from(agentRuntimeState)
      .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!existing) return false;
    const stored = readProviderRateLimits(existing.stateJson);
    const merged = mergeProviderRateLimitSnapshots(stored, next);
    if (stored && JSON.stringify(stored) === JSON.stringify(merged)) return false;
    const patch = JSON.stringify({ [PROVIDER_RATE_LIMITS_STATE_KEY]: merged });
    await tx
      .update(agentRuntimeState)
      .set({ stateJson: sql`coalesce(${agentRuntimeState.stateJson}, '{}'::jsonb) || ${patch}::jsonb` })
      .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)));
    return true;
  });
  if (changed) {
    publishLiveEvent({
      companyId: binding.companyId,
      type: "agent.runtime_state.updated",
      payload: { agentId: binding.agentId },
    });
  }
  return changed;
}

export const PROVIDER_USAGE_CONFIRMED_STATE_KEY = "providerUsageConfirmedAt";

export function readProviderUsageConfirmations(stateJson: Record<string, unknown> | null | undefined): Record<string, number> {
  const stored = stateJson?.[PROVIDER_USAGE_CONFIRMED_STATE_KEY];
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  return Object.fromEntries(Object.entries(stored).flatMap(([account, value]) => {
    const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
    return Number.isFinite(at) ? [[account, at]] : [];
  }));
}

export const hasProviderUsageConfirmation = sql`jsonb_exists(${agentRuntimeState.stateJson}, ${PROVIDER_USAGE_CONFIRMED_STATE_KEY})`;

export async function companyProviderUsageConfirmations(db: Db, companyId: string): Promise<Record<string, number>> {
  const rows = await db.select({ confirmed: sql<unknown>`${agentRuntimeState.stateJson} -> ${PROVIDER_USAGE_CONFIRMED_STATE_KEY}::text` })
    .from(agentRuntimeState).where(and(eq(agentRuntimeState.companyId, companyId), hasProviderUsageConfirmation));
  const latest: Record<string, number> = {};
  for (const { confirmed } of rows) {
    for (const [key, at] of Object.entries(readProviderUsageConfirmations({ [PROVIDER_USAGE_CONFIRMED_STATE_KEY]: confirmed }))) {
      latest[key] = Math.max(latest[key] ?? 0, at);
    }
  }
  return latest;
}

export async function recordProviderUsageConfirmed(db: Db, input: {
  companyId: string; confirmedAt: Date; identityKey: string; agentIds: Iterable<string>;
}): Promise<void> {
  const agentIds = [...new Set(input.agentIds)].sort();
  await db.transaction(async (tx) => {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.providerLimitConfirmation, "*");
    for (const agentId of agentIds) {
      const [agent] = await tx.select({ adapterType: agents.adapterType }).from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, input.companyId)));
      if (!agent) continue;
      await tx.insert(agentRuntimeState)
        .values({ agentId, companyId: input.companyId, adapterType: agent.adapterType, stateJson: {} })
        .onConflictDoNothing({ target: agentRuntimeState.agentId });
      const scope = and(eq(agentRuntimeState.agentId, agentId), eq(agentRuntimeState.companyId, input.companyId));
      const [existing] = await tx.select({ stateJson: agentRuntimeState.stateJson }).from(agentRuntimeState).where(scope).for("update");
      if (!existing) continue;
      const confirmations = readProviderUsageConfirmations(existing.stateJson);
      confirmations[input.identityKey] = Math.max(confirmations[input.identityKey] ?? 0, input.confirmedAt.getTime());
      const patch = JSON.stringify({ [PROVIDER_USAGE_CONFIRMED_STATE_KEY]: Object.fromEntries(
        Object.entries(confirmations).map(([account, at]) => [account, new Date(at).toISOString()])) });
      await tx.update(agentRuntimeState)
        .set({ stateJson: sql`coalesce(${agentRuntimeState.stateJson}, '{}'::jsonb) || ${patch}::jsonb` })
        .where(scope);
    }
  });
}

export function withoutProviderUsageConfirmations<T extends { stateJson: Record<string, unknown> }>(state: T | null): T | null {
  if (!state?.stateJson || !(PROVIDER_USAGE_CONFIRMED_STATE_KEY in state.stateJson)) return state;
  const { [PROVIDER_USAGE_CONFIRMED_STATE_KEY]: _confirmations, ...stateJson } = state.stateJson;
  return { ...state, stateJson };
}

/** Runtime state keys that describe the provider account, not the session. */
export const preservedAccountRuntimeState = () => sql<Record<string, unknown>>`(
  select coalesce(jsonb_object_agg(kept.key, kept.value), '{}'::jsonb)
  from jsonb_each(${agentRuntimeState.stateJson}) kept
  where kept.key in (${PROVIDER_RATE_LIMITS_STATE_KEY}, ${PROVIDER_USAGE_CONFIRMED_STATE_KEY}))`;
