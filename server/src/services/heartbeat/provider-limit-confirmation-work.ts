import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";

type Scope = { companyId: string };
type Entry = Scope & { id: string; dueAt: number };

export function registerProviderLimitConfirmationWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  owner: {
    listConfirmedCompanies(companyId?: string): Promise<string[]>;
    resumeConfirmed(companyId: string): Promise<{ failed: number; limitedUntil?: Date | null }>;
    schedulingSuppressed(): Promise<boolean>;
    subscribeRefresh(refresh: () => void): () => void;
  },
  canRun: () => boolean,
) {
  let unsubscribe: (() => void) | undefined;
  const worker = registerScopedDeadlineWork<Entry, Scope>(coordinator, {
    queue: DELIVERY_QUEUES.providerLimitConfirmation,
    decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint) as Scope,
    matches: (entry, scope) => !scope || entry.companyId === scope.companyId,
    load: async scope => (await owner.listConfirmedCompanies(scope?.companyId)).map(companyId => ({ id: companyId, companyId, dueAt: 0 })),
    check: async entry => {
      if (await owner.schedulingSuppressed()) return null;
      const { failed, limitedUntil } = await owner.resumeConfirmed(entry.companyId);
      if (failed) throw new Error(`${failed} confirmed provider limit waits could not resume`);
      return limitedUntil ? { ...entry, dueAt: limitedUntil.getTime() } : null;
    },
    onStop: () => unsubscribe?.(),
  }, canRun);
  unsubscribe = owner.subscribeRefresh(() => worker.refresh());
  return worker;
}
