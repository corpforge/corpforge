import { useQuery } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { classifyError, describeError } from "@/api/errors";
import { agentsApi } from "@/api/agents";
import { Button } from "@/components/ui/button";
import { InlineBanner } from "@/components/InlineBanner";
import { QueryErrorState } from "@/components/QueryView";
import { formatMonitorAbsolute, formatMonitorEta } from "@/lib/issue-monitor";
import { queryKeys } from "@/lib/queryKeys";
import { useProviderLimitCheck } from "../hooks/useProviderLimitCheck";

type ProviderLimitCheckState = ReturnType<typeof useProviderLimitCheck>;

export function ProviderLimitCheckButton({ check }: { check: ProviderLimitCheckState }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="shrink-0 shadow-none"
      onClick={() => check.mutate()}
      disabled={check.isPending}
    >
      {check.isPending ? "Checking…" : "Check usage limit"}
    </Button>
  );
}

export function ProviderLimitCheckMessage({ check }: { check: ProviderLimitCheckState }) {
  if (check.isPending) return null;
  if (check.error) {
    return <p role="alert">{describeError(check.error, { action: "check the usage limit" }).body}</p>;
  }
  return check.data ? <p role="status">{check.data.message}</p> : null;
}

export function ProviderLimitCheckAction({ issueId }: { issueId: string }) {
  const check = useProviderLimitCheck({ kind: "issue", issueId });
  return (
    <div className="flex flex-col items-start gap-2 text-xs">
      <ProviderLimitCheckButton check={check} />
      <ProviderLimitCheckMessage check={check} />
    </div>
  );
}

export function AgentProviderLimitBanner({ agentId, companyId }: { agentId: string; companyId: string }) {
  const { data: wait, error, isFetching, refetch } = useQuery({
    queryKey: [...queryKeys.heartbeats(companyId, agentId), "provider-limit"],
    queryFn: () => agentsApi.providerLimit(agentId, companyId),
  });
  const check = useProviderLimitCheck({ kind: "agent", agentId, companyId });
  const waiting = wait?.waiting ?? 0;
  if (error) {
    if (classifyError(error) === "forbidden") return null;
    return (
      <div className="flex flex-col gap-2">
        <QueryErrorState error={error} action="read the usage limit status" onRetry={() => void refetch()} retrying={isFetching} />
        {check.data ? <InlineBanner tone="info" icon={Clock} title="Usage limit check"><ProviderLimitCheckMessage check={check} /></InlineBanner> : null}
      </div>
    );
  }
  if (!waiting && !check.data) return null;
  if (!waiting) {
    return <InlineBanner tone="info" icon={Clock} title="Usage limit check"><ProviderLimitCheckMessage check={check} /></InlineBanner>;
  }
  const now = new Date();
  return (
    <InlineBanner
      tone="info"
      icon={Clock}
      title="Waiting for the provider usage limit"
      actions={<ProviderLimitCheckButton check={check} />}
    >
      <div className="flex flex-col gap-2">
        <span>
          {waiting === 1 ? "1 task waits" : `${waiting} tasks wait`} for this agent&apos;s account.
          {wait?.resetAt ? ` Work starts ${formatMonitorEta(wait.resetAt, now)} · ${formatMonitorAbsolute(wait.resetAt, {}, now)} (your time).` : ""}
          {" "}If you restored usage, check it now.
        </span>
        <ProviderLimitCheckMessage check={check} />
      </div>
    </InlineBanner>
  );
}
