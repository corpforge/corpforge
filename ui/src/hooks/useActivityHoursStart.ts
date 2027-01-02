import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@corpforge/shared";
import { describeError } from "../api/errors";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";

export interface ActivityHoursStart {
  start: () => void;
  pending: boolean;
  message: string | null;
  error: string | null;
}

export function useActivityHoursStart(issue: Issue | null | undefined): ActivityHoursStart | null {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (target: { issueId: string; identifier: string | null; runId: string }) =>
      issuesApi.startActivityHoursWait(target.issueId, target.runId),
    onSettled: async (_result, _error, target) => {
      const refs = target.identifier ? [target.issueId, target.identifier] : [target.issueId];
      for (const key of [queryKeys.issues.activity, queryKeys.issues.runs, queryKeys.issues.liveRuns, queryKeys.issues.activeRun]) {
        for (const ref of refs) void queryClient.invalidateQueries({ queryKey: key(ref) });
      }
      await Promise.all(refs.map(ref => queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(ref) })));
    },
  });
  const wait = issue?.scheduledRetry;
  if (!issue || !wait) return null;
  const keys = [issue.id, issue.identifier].flatMap(ref => ref ? [queryKeys.issues.detail(ref)] : []);
  const outdated = keys.some(queryKey => {
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    return query?.isActive() && query.state.isInvalidated;
  });
  const pressed = mutation.variables?.runId === wait.runId;
  return {
    start: () => mutation.mutate({ issueId: issue.id, identifier: issue.identifier ?? null, runId: wait.runId }),
    pending: pressed && mutation.isPending,
    message: pressed && outdated ? mutation.data?.message ?? null : null,
    error: pressed && mutation.error ? describeError(mutation.error, { action: "start the work" }).body : null,
  };
}
