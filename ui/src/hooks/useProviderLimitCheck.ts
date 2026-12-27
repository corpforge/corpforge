import { useMutation, useQueryClient } from "@tanstack/react-query";
import { agentsApi } from "../api/agents";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";

export type ProviderLimitCheckTarget =
  | { kind: "issue"; issueId: string; identifier?: string | null }
  | { kind: "agent"; agentId: string; companyId: string };

export function useProviderLimitCheck(target: ProviderLimitCheckTarget) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => target.kind === "issue"
      ? issuesApi.checkProviderLimitNow(target.issueId)
      : agentsApi.checkProviderLimitNow(target.agentId, target.companyId),
    onSuccess: (result) => {
      if (result.outcome === "still_limited" || result.outcome === "check_failed") return;
      if (target.kind === "issue") {
        for (const key of [queryKeys.issues.detail, queryKeys.issues.activity, queryKeys.issues.runs, queryKeys.issues.liveRuns, queryKeys.issues.activeRun]) {
          void queryClient.invalidateQueries({ queryKey: key(target.issueId) });
          if (target.identifier) void queryClient.invalidateQueries({ queryKey: key(target.identifier) });
        }
        return;
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(target.companyId, target.agentId) });
    },
  });
}
