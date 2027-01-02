import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";

type Entry = { id: string; companyId: string; dueAt: number };

export function registerProviderLimitConfirmationWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  owner: {
    listConfirmedCompanies(): Promise<string[]>;
    resumeConfirmed(companyId: string): Promise<{ failed: number }>;
    schedulingSuppressed(): Promise<boolean>;
    subscribeRefresh(refresh: () => void): () => void;
  },
  canRun: () => boolean,
) {
  let unsubscribe: (() => void) | undefined;
  const worker = registerScopedDeadlineWork<Entry, never>(coordinator, {
    queue: DELIVERY_QUEUES.providerLimitConfirmation,
    decodeScope: () => undefined,
    matches: () => true,
    load: async () => (await owner.listConfirmedCompanies()).map(companyId => ({ id: companyId, companyId, dueAt: 0 })),
    check: async ({ companyId }) => {
      if (await owner.schedulingSuppressed()) return null;
      const { failed } = await owner.resumeConfirmed(companyId);
      if (failed) throw new Error(`${failed} confirmed provider limit waits could not resume`);
      return null;
    },
    onStop: () => unsubscribe?.(),
  }, canRun);
  unsubscribe = owner.subscribeRefresh(() => worker.refresh());
  return worker;
}
