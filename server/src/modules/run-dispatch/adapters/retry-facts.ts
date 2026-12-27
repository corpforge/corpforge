import { ISSUE_DISPOSITION_REPAIR_RETRY_REASON } from "@corpforge/shared";
import type { parseIssueExecutionState } from "../../../services/issue-execution-policy.js";
import { REQUESTED_SHUTDOWN_PREPARATION_RETRY_REASON } from "../../../services/server-shutdown-cause.js";
import type { ReviewParticipantFacts, RetryReasonKind } from "../domain/policy.js";
import { MAX_TURN_CONTINUATION_RETRY_REASON } from "../domain/wake-context.js";

export function classifyRetryReasonKind(retryReason: string | null): RetryReasonKind {
  if (retryReason === MAX_TURN_CONTINUATION_RETRY_REASON) return "max_turn_continuation";
  if (retryReason === ISSUE_DISPOSITION_REPAIR_RETRY_REASON) return "disposition_repair";
  if ((retryReason === "ai_connection_busy" || retryReason === "ai_connection_pool_wait")) return "ai_connection_wait";
  if (["native_safe_replacement", "native_provider_overloaded", "interrupted_preparation",
    REQUESTED_SHUTDOWN_PREPARATION_RETRY_REASON].includes(retryReason ?? "")) return "native_safe_replacement";
  return "other";
}

export function buildReviewParticipantFacts(input: {
  isInReview: boolean;
  executionState: ReturnType<typeof parseIssueExecutionState>;
}): ReviewParticipantFacts {
  const currentParticipant = input.executionState?.currentParticipant ?? null;
  return {
    isInReview: input.isInReview,
    hasParticipant: currentParticipant !== null,
    participantIsAgent: currentParticipant?.type === "agent",
    participantAgentId:
      currentParticipant?.type === "agent" ? (currentParticipant.agentId ?? null) : null,
    currentStageType: input.executionState?.currentStageType ?? null,
    currentParticipant: currentParticipant as Record<string, unknown> | null,
  };
}
