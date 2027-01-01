import type { GateDecision } from "../domain/policy.js";
import type {
  CancelStaleQueuedRunOutcome,
  PromoteScheduledRetryOutcome,
  RetryStartObstacle,
  ReturnQueuedRetryToWaitOutcome,
  StartWaitingRetryOutcome,
} from "./types.js";

export type DueRetryRun = {
  runId: string;
  companyId: string;
};

export type ListDueRetriesInput = {
  now: Date;
  cutoff: Date | null;
  limit: number;
};

export type EvaluateScheduledRetryGateInput = {
  runId: string;
  companyId: string;
  retryReasonOverride: string;
  now: Date;
};

/** Read-only scheduled-retry operations exposed to application use cases. */
export interface ScheduledRetryReader {
  nextScheduledRetryAt(input: { cutoff: Date | null }): Promise<number | null>;
  evaluateScheduledRetryGate(input: EvaluateScheduledRetryGateInput): Promise<GateDecision>;
  listDueRetries(input: ListDueRetriesInput): Promise<DueRetryRun[]>;
}

export type PromoteOrCancelDueRetryInput = {
  runId: string;
  companyId: string;
  now: Date;
};

export type StartWaitingRetryInput = PromoteOrCancelDueRetryInput & {
  expectedScheduledRetryAt: Date;
  requestPayload: Record<string, unknown>;
};

export type ReturnQueuedRetryToWaitInput = PromoteOrCancelDueRetryInput & {
  scheduledRetryAt: Date;
  removeRequestPayloadKey: string;
  obstacle: RetryStartObstacle | null;
};

export type CancelStaleQueuedRunInput = {
  runId: string;
  companyId: string;
  now: Date;
  expectedStatus: "queued" | "running";
};

export type DispatchResolvedInteractionInput<T> = CancelStaleQueuedRunInput & {
  reservationId: string;
  recoveryLeaseOwner?: string;
  enforceContinuationOwnership?: boolean;
  dispatch: (markDispatchStarted: () => void) => Promise<T>;
};

export type DispatchResolvedInteractionOutcome<T> =
  | { dispatched: true; resultPromise: Promise<T> }
  | { dispatched: false; admissionBlockReason: string }
  | { dispatched: false; cancellation: CancelStaleQueuedRunOutcome };

/** Semantic database operations; persistence rows and transaction handles stay inside the adapter. */
export interface RunDispatchWriter {
  promoteOrCancelDueRetry(input: PromoteOrCancelDueRetryInput): Promise<PromoteScheduledRetryOutcome>;
  startWaitingRetry(input: StartWaitingRetryInput): Promise<StartWaitingRetryOutcome>;
  returnQueuedRetryToWait(input: ReturnQueuedRetryToWaitInput): Promise<ReturnQueuedRetryToWaitOutcome>;
  cancelStaleQueuedRun(input: CancelStaleQueuedRunInput): Promise<CancelStaleQueuedRunOutcome>;
  dispatchResolvedInteractionIfCurrent<T>(
    input: DispatchResolvedInteractionInput<T>,
  ): Promise<DispatchResolvedInteractionOutcome<T>>;
}
