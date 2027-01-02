import { useMemo, useState } from "react";
import { Clock, X } from "lucide-react";
import { issueProviderLimitWait, PROVIDER_QUOTA_MONITOR_SERVICE_NAME, type Issue, type IssueWorkProduct, type ScheduledRetryWaitKind } from "@corpforge/shared";

import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import { InlineBanner } from "@/components/InlineBanner";
import { IssuePullRequestLinks } from "@/components/IssuePullRequestLinks";
import { getIssuePullRequests, pullRequestNeedsReview } from "@/lib/issue-pull-requests";
import { ProviderLimitCheckButton, ProviderLimitCheckMessage } from "@/components/ProviderLimitCheck";
import { useProviderLimitCheck } from "@/hooks/useProviderLimitCheck";
import type { ActivityHoursStart } from "@/hooks/useActivityHoursStart";
import { cn } from "@/lib/utils";
import {
  areAutomaticMonitorChecksPaused,
  canCheckIssueMonitorNow,
  deriveMonitorState,
  formatMonitorAbsolute,
  formatMonitorEta,
  useMonitorCountdown,
  type DerivedMonitorState,
  type MonitorDisplayState,
} from "@/lib/issue-monitor";

/** Matches the `Date | string` inputs accepted by the issue-monitor helpers. */
type MonitorDate = Date | string;

/**
 * States in which the waiting-monitor surfaces (top banner + composer strip)
 * are shown. `cleared` and `none` hide both surfaces entirely — see
 * wireframe 04 (PAP-14557).
 */
const WAITING_STATES: readonly MonitorDisplayState[] = [
  "scheduled",
  "retrying",
  "due-now",
  "overdue",
];

export function isWaitingMonitorState(state: MonitorDisplayState): boolean {
  return WAITING_STATES.includes(state);
}

export function hasVisibleMonitorSurface(issue: Issue, hasActiveRun = false): boolean {
  if (showsProviderLimitBanner(issue, hasActiveRun)) return false;
  if (!issue.conversationAgentId && showsActivityHoursWait(issue, hasActiveRun)) return false;
  const derived = deriveMonitorState(issue);
  return isWaitingMonitorState(derived.state) && derived.nextCheckAt !== null;
}

function showsProviderLimitBanner(issue: Issue, hasActiveRun: boolean): boolean {
  return monitorSurfaceCopy(issue, new Date(), 0, hasActiveRun)?.action === "provider-limit";
}

function showsActivityHoursWait(issue: Issue, hasActiveRun: boolean): boolean {
  return monitorSurfaceCopy(issue, new Date(), 0, hasActiveRun)?.activityHoursWait === true;
}

export function waitBannerReplacesInterruption(issue: Issue, hasActiveRun: boolean): boolean {
  const { interruption } = issue;
  if (interruption?.retryWait?.reason === "activity_hours") return showsActivityHoursWait(issue, hasActiveRun);
  if (!interruption || interruption.responsibility !== "system" || interruption.projectAccess
    || interruption.retryWait || interruption.recoveryStep || interruption.retryPreparationFailed || !showsProviderLimitBanner(issue, hasActiveRun)) return false;
  return issueProviderLimitWait(issue) !== "hold" || readLimitHold(issue).automatic;
}

function readLimitHold(issue: Issue): { resetAt: string | null; automatic: boolean } {
  const evidence = issue.activeRecoveryAction?.evidence;
  const resetAt = typeof evidence?.providerLimitResetAt === "string" ? evidence.providerLimitResetAt : null;
  return { resetAt, automatic: resetAt !== null && evidence?.providerLimitAutomatic === true && !evidence.providerLimitResume };
}

export interface MonitorSurfaceCopy {
  /** Prominent lead for the top banner, e.g. "Waiting on monitor — resumes in 2h 12m". */
  bannerTitle: string;
  /** Prominent lead for the composer strip, e.g. "Resumes in 2h 12m". */
  stripTitle: string;
  /** Muted detail line for the banner (absolute time carries a "(your time)" hint). */
  bannerMeta: string[];
  /** Muted detail line for the composer strip. */
  stripMeta: string[];
  /** `warning` (amber) once overdue, `info` (blue) while still on schedule. */
  tone: "info" | "warning";
  workspaceWait?: boolean;
  pullRequestReview?: boolean;
  automaticChecksPaused?: boolean;
  checkUnavailable?: boolean;
  executionWait?: boolean;
  activityHoursWait?: boolean;
  action?: "monitor" | "retry" | "provider-limit" | "activity-hours";
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

function providerLimitCopy(resetAt: MonitorDate | null, now: MonitorDate, automatic = true): MonitorSurfaceCopy {
  const passed = resetAt !== null && new Date(resetAt).getTime() <= new Date(now).getTime();
  const hint = automatic ? "If you restored usage, check it now."
    : resetAt === null ? "Retry the task when usage is available. If you restored usage, check it now."
    : passed ? "Retry the task now, or check the usage limit first."
    : "Retry the task after that time. If you restored usage sooner, check it now.";
  const start = resetAt === null ? null
    : `${automatic ? `Work starts ${formatMonitorEta(resetAt, now)}` : passed ? "The limit was due to reset" : `The limit resets ${formatMonitorEta(resetAt, now)}`} · ${formatMonitorAbsolute(resetAt, {}, now)}`;
  return {
    bannerTitle: "Waiting for the provider usage limit",
    stripTitle: "Waiting for the provider usage limit",
    bannerMeta: [start ? `${start} (your time)` : "The provider did not report when the limit resets.", hint],
    stripMeta: [start ?? "The provider did not report when the limit resets.", hint],
    tone: "info",
    action: "provider-limit",
  };
}

/**
 * Pure copy builder shared by the banner and the composer strip so both
 * surfaces render one consistent copy system (see wireframe 04). Kept free of
 * hooks/`Date.now()` so it is deterministic under test.
 */
export function buildMonitorSurfaceCopy(
  derived: DerivedMonitorState,
  now: MonitorDate,
  scheduledRetryReason?: string | null,
  pendingPullRequestReviews = 0,
  issueStatus?: string,
  hasActiveRun = false,
  retryWaitKind: ScheduledRetryWaitKind | null = null,
  startsAfterCleanup = false,
): MonitorSurfaceCopy | null {
  if (!isWaitingMonitorState(derived.state) || !derived.nextCheckAt) return null;

  if (derived.source === "monitor" && areAutomaticMonitorChecksPaused({ status: issueStatus })) {
    const canCheckNow = canCheckIssueMonitorNow({ status: issueStatus }, derived.serviceName);
    const hint = canCheckNow
      ? "This task is blocked. You can ask the agent to check now."
      : "Resume this task to continue checking.";
    return {
      bannerTitle: "Automatic checks paused",
      stripTitle: "Automatic checks paused",
      bannerMeta: [hint],
      stripMeta: [hint],
      tone: "info",
      automaticChecksPaused: true,
      checkUnavailable: !canCheckNow,
      action: "monitor",
    };
  }

  if (derived.source === "scheduled-retry" && scheduledRetryReason === "workspace_busy") {
    return {
      bannerTitle: "Waiting for workspace",
      stripTitle: "Waiting for workspace",
      bannerMeta: ["Another task is using this workspace. Work starts automatically when it is available."],
      stripMeta: ["Work starts automatically when the workspace is available."],
      tone: "info",
      workspaceWait: true,
    };
  }

  const eta = formatMonitorEta(derived.nextCheckAt, now); // "in 2h 12m" | "due now" | "overdue by 18m"
  const absolute = formatMonitorAbsolute(derived.nextCheckAt, {}, now); // local time, e.g. "Today, 4:08 PM"
  if (derived.source === "scheduled-retry" && retryWaitKind === "provider_limit") return providerLimitCopy(derived.nextCheckAt, now);
  if (derived.source === "scheduled-retry" && retryWaitKind === "activity_hours" && startsAfterCleanup) {
    return {
      bannerTitle: "Waiting for the previous run to close",
      stripTitle: "Waiting for the previous run to close",
      bannerMeta: ["Work starts when it finishes."],
      stripMeta: ["Work starts when it finishes."],
      tone: "info",
      activityHoursWait: true,
      executionWait: true,
    };
  }
  if (derived.source === "scheduled-retry" && retryWaitKind === "activity_hours") {
    return {
      bannerTitle: "Waiting for activity hours",
      stripTitle: "Waiting for activity hours",
      bannerMeta: [`Work starts ${eta} · ${absolute} (your time)`],
      stripMeta: [`Work starts ${eta} · ${absolute}`],
      tone: "info",
      activityHoursWait: true,
      action: "activity-hours",
    };
  }
  const awaitingPullRequestReview = derived.source === "monitor" && derived.serviceName?.toLowerCase() === "github" && pendingPullRequestReviews > 0;
  if (derived.source === "monitor" && hasActiveRun) {
    const hint = "The check can start after the current run finishes saving its work.";
    return {
      bannerTitle: "Monitor waits for current run",
      stripTitle: "Monitor waits for current run",
      bannerMeta: [hint, `Scheduled for ${absolute} (your time)`],
      stripMeta: [hint, `Scheduled for ${absolute}`],
      tone: "info",
      executionWait: true,
      checkUnavailable: true,
      pullRequestReview: awaitingPullRequestReview,
    };
  }
  if (derived.source === "monitor" && derived.serviceName === PROVIDER_QUOTA_MONITOR_SERVICE_NAME) return providerLimitCopy(derived.nextCheckAt, now);
  if (awaitingPullRequestReview) {
    return {
      bannerTitle: "Pull request review requested",
      stripTitle: "Pull request review requested",
      bannerMeta: [`Next check ${eta} · ${absolute} (your time)`],
      stripMeta: [`Next check ${eta} · ${absolute}`],
      tone: derived.state === "overdue" ? "warning" : "info",
      pullRequestReview: true,
      action: "monitor",
    };
  }
  if (derived.source === "scheduled-retry" && scheduledRetryReason === "ai_connection_pool_wait") {
    return {
      bannerTitle: "Pool exhausted",
      stripTitle: "Pool exhausted",
      bannerMeta: [`Usage recheck ${eta} · ${absolute} (your time)`, "Tasks with a selected account keep it while waiting. Work resumes when usage permits."],
      stripMeta: [`Usage recheck ${eta} · ${absolute}`, "Tasks with a selected account keep it while waiting."],
      tone: "info",
      action: "retry",
    };
  }

  const isScheduledRetryOnly = derived.source === "scheduled-retry";

  let bannerTitle: string;
  let stripTitle: string;
  let statusHint: string | null = null;
  switch (derived.state) {
    case "scheduled":
    case "retrying":
      bannerTitle = isScheduledRetryOnly ? `Agent resumes ${eta}` : `Waiting on monitor — resumes ${eta}`;
      stripTitle = `Resumes ${eta}`;
      break;
    case "due-now":
      bannerTitle = isScheduledRetryOnly ? "Agent retry due now" : "Waiting on monitor — due now";
      stripTitle = "Due now";
      statusHint = "Checking momentarily…";
      break;
    case "overdue":
    default:
      bannerTitle = isScheduledRetryOnly ? `Agent retry ${eta}` : `Waiting on monitor — ${eta}`;
      stripTitle = capitalize(eta);
      statusHint = "Fires on next tick";
      break;
  }

  const attemptLabel = derived.attemptCount >= 1 ? `Attempt ${derived.attemptCount}` : null;
  const serviceLabel = derived.serviceName ? `Watching: ${derived.serviceName}` : null;

  const bannerMeta = [statusHint, `${absolute} (your time)`, attemptLabel, serviceLabel].filter(
    (piece): piece is string => Boolean(piece),
  );
  const stripMeta = [statusHint, absolute, attemptLabel, serviceLabel].filter(
    (piece): piece is string => Boolean(piece),
  );

  return {
    bannerTitle,
    stripTitle,
    bannerMeta,
    stripMeta,
    tone: derived.state === "overdue" ? "warning" : "info",
    action: isScheduledRetryOnly ? "retry" : "monitor",
  };
}

function monitorSurfaceCopy(issue: Issue, now: Date, pendingPullRequestReviews: number, hasActiveRun: boolean): MonitorSurfaceCopy | null {
  if (issueProviderLimitWait(issue) === "scheduled_retry") return providerLimitCopy(issue.scheduledRetry?.scheduledRetryAt ?? null, now);
  if (issueProviderLimitWait(issue) === "hold") {
    const { resetAt, automatic } = readLimitHold(issue);
    return hasActiveRun ? null : providerLimitCopy(resetAt, now, automatic);
  }
  return buildMonitorSurfaceCopy(deriveMonitorState(issue, now), now, issue.scheduledRetry?.scheduledRetryReason, pendingPullRequestReviews, issue.status, hasActiveRun, issue.scheduledRetry?.waitKind, issue.scheduledRetry?.startsAfterCleanup);
}

function useMonitorSurfaceCopy(issue: Issue, pendingPullRequestReviews: number, hasActiveRun: boolean): MonitorSurfaceCopy | null {
  // `nextCheckAt` is stable for a given issue; derive once to seed the ticking
  // countdown cadence, then re-derive against the live clock so the surfaces
  // roll scheduled → due → overdue on their own.
  const nextCheckAt = useMemo(() => {
    const limitWait = issueProviderLimitWait(issue);
    if (limitWait === "scheduled_retry") return issue.scheduledRetry?.scheduledRetryAt ?? null;
    if (limitWait === "hold") return readLimitHold(issue).resetAt;
    const derived = deriveMonitorState(issue);
    return derived.source === "monitor" && areAutomaticMonitorChecksPaused(issue) ? null : derived.nextCheckAt;
  }, [issue]);
  const now = useMonitorCountdown(nextCheckAt);
  return useMemo(() => monitorSurfaceCopy(issue, now, pendingPullRequestReviews, hasActiveRun), [issue, now, pendingPullRequestReviews, hasActiveRun]);
}

function CheckNowButton({
  onCheckNow,
  checkingNow,
  reviewRequested = false,
  label,
}: {
  onCheckNow: () => void;
  checkingNow: boolean;
  reviewRequested?: boolean;
  label?: string;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="shrink-0 shadow-none"
      onClick={onCheckNow}
      disabled={checkingNow}
    >
      {checkingNow ? "Checking…" : label ?? (reviewRequested ? "Check status" : "Check now")}
    </Button>
  );
}

function CancelMonitorButton({ onCancel }: { onCancel: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = async () => {
    setPending(true);
    setError(null);
    try {
      await onCancel();
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to cancel the monitor. Try again.");
    } finally {
      setPending(false);
    }
  };
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!pending) { setOpen(next); setError(null); } }}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="ghost" size="icon" className="absolute right-2 top-2" aria-label="Cancel monitor" title="Cancel monitor">
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel monitor?</AlertDialogTitle>
          <AlertDialogDescription>This removes the scheduled monitor check. The agent will no longer resume from this monitor. You can send a message to continue the task.</AlertDialogDescription>
        </AlertDialogHeader>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Keep monitor</AlertDialogCancel>
          <Button type="button" variant="destructive" disabled={pending} onClick={() => void cancel()}>{pending ? "Cancelling…" : "Cancel monitor"}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function SurfaceAction({ copy, issue, onCheckNow, checkingNow, onRetryNow, retryingNow, activityHoursStart }: {
  copy: MonitorSurfaceCopy;
} & Pick<IssueMonitorSurfaceProps, "issue" | "onCheckNow" | "checkingNow" | "onRetryNow" | "retryingNow" | "activityHoursStart">) {
  if (copy.checkUnavailable) return null;
  if (copy.action === "activity-hours" && activityHoursStart && issue.scheduledRetry?.canStartNow) {
    return (
      <Button type="button" variant="outline" size="sm" className="shrink-0 shadow-none" onClick={activityHoursStart.start} disabled={activityHoursStart.pending}>
        {activityHoursStart.pending ? "Starting…" : "Start now"}
      </Button>
    );
  }
  if (copy.action === "monitor" && onCheckNow) {
    return <CheckNowButton onCheckNow={onCheckNow} checkingNow={checkingNow ?? false} reviewRequested={copy.pullRequestReview} />;
  }
  if (copy.action === "retry" && onRetryNow) {
    return <CheckNowButton onCheckNow={onRetryNow} checkingNow={retryingNow ?? false} label="Retry now" />;
  }
  return null;
}

function ActivityHoursStartMessage({ copy, issue, start, className }: {
  copy: MonitorSurfaceCopy; issue: Issue; start?: ActivityHoursStart | null; className?: string;
}) {
  if (copy.action !== "activity-hours" || start?.pending) return null;
  if (start?.error) return <p role="alert" className={className}>{start.error}</p>;
  const message = start?.message ?? issue.scheduledRetry?.startBlockedMessage;
  return message ? <p role="status" className={className}>{message}</p> : null;
}

export interface IssueMonitorSurfaceProps {
  issue: Issue;
  hasActiveRun?: boolean;
  onCheckNow?: (() => void) | null;
  checkingNow?: boolean;
  onRetryNow?: (() => void) | null;
  retryingNow?: boolean;
  workProducts?: IssueWorkProduct[] | null;
  checkError?: string | null;
  onCancelMonitor?: (() => Promise<unknown>) | null;
  canCheckProviderLimit?: boolean;
  activityHoursStart?: ActivityHoursStart | null;
}

function ProviderLimitBanner({ copy, issue, canCheck, onCancel, className }: {
  copy: MonitorSurfaceCopy | null;
  issue: Issue;
  canCheck: boolean;
  onCancel: (() => Promise<unknown>) | null;
  className?: string;
}) {
  const check = useProviderLimitCheck({ kind: "issue", issueId: issue.id, identifier: issue.identifier });
  if (!copy) {
    return check.data || check.error
      ? <InlineBanner tone="info" icon={Clock} title="Usage limit check" className={cn("my-3", className)}><ProviderLimitCheckMessage check={check} /></InlineBanner>
      : null;
  }
  return (
    <InlineBanner tone={copy.tone} icon={Clock} title={copy.bannerTitle} className={cn("relative my-3", onCancel && "pr-12", className)} actions={canCheck ? <ProviderLimitCheckButton check={check} /> : undefined}>
      {onCancel ? <CancelMonitorButton onCancel={onCancel} /> : null}
      <div className="flex flex-col gap-2">
        <span>{(canCheck ? copy.bannerMeta : copy.bannerMeta.slice(0, 1)).join("  ·  ")}</span>
        <ProviderLimitCheckMessage check={check} />
      </div>
    </InlineBanner>
  );
}

function PersistentProviderLimitBanner(props: Parameters<typeof ProviderLimitBanner>[0]) {
  const [shown, setShown] = useState(false);
  if (props.copy && !shown) setShown(true);
  return props.copy || shown ? <ProviderLimitBanner {...props} /> : null;
}

export function IssueProviderLimitBanner({ issue, hasActiveRun = false, canCheckProviderLimit = true, className }: Pick<IssueMonitorSurfaceProps, "issue" | "hasActiveRun" | "canCheckProviderLimit"> & { className?: string }) {
  const copy = useMonitorSurfaceCopy(issue, 0, hasActiveRun);
  return <PersistentProviderLimitBanner key={issue.id} copy={copy?.action === "provider-limit" ? copy : null} issue={issue} canCheck={canCheckProviderLimit} onCancel={null} className={className} />;
}

/**
 * Pinned banner rendered between the issue title and description while a
 * monitor is waiting. Replaces the description-area "Monitor scheduled" card
 * for the waiting state (PAP-14557 decision 1) — the two never render at once.
 */
export function IssueMonitorBanner(props: IssueMonitorSurfaceProps) {
  const { issue, hasActiveRun = false, workProducts, onCancelMonitor, canCheckProviderLimit = true } = props;
  const reviews = getIssuePullRequests(workProducts).filter(pullRequestNeedsReview);
  const copy = useMonitorSurfaceCopy(issue, reviews.length, hasActiveRun);
  const limitCopy = copy?.action === "provider-limit" ? copy : null;
  const canCancel = onCancelMonitor && issueProviderLimitWait(issue) === "monitor";
  return <>
    <PersistentProviderLimitBanner key={issue.id} copy={limitCopy} issue={issue} canCheck={canCheckProviderLimit} onCancel={canCancel ? onCancelMonitor : null} />
    {limitCopy ? null : <MonitorBanner {...props} copy={copy} reviews={reviews} />}
  </>;
}

function MonitorBanner({
  issue,
  copy,
  reviews,
  onCheckNow = null,
  checkingNow = false,
  onRetryNow = null,
  retryingNow = false,
  checkError,
  onCancelMonitor,
  activityHoursStart,
}: IssueMonitorSurfaceProps & { copy: MonitorSurfaceCopy | null; reviews: ReturnType<typeof getIssuePullRequests> }) {
  if (!copy) return null;

  // A busy workspace is a transient system wait the user cannot act on. It stays
  // a quiet status (composer strip, properties row), never a pinned notice.
  if (copy.workspaceWait) return null;

  const canCancel = onCancelMonitor && deriveMonitorState(issue).source === "monitor";

  return (
    <InlineBanner
      tone={copy.tone}
      icon={Clock}
      title={copy.bannerTitle}
      className={cn("relative my-3", canCancel && "pr-12")}
      actions={<SurfaceAction copy={copy} issue={issue} activityHoursStart={activityHoursStart} onCheckNow={onCheckNow} checkingNow={checkingNow} onRetryNow={onRetryNow} retryingNow={retryingNow} />}
    >
      {canCancel ? <CancelMonitorButton key={issue.id} onCancel={onCancelMonitor} /> : null}
      <div className="flex flex-col gap-2">
        {copy.pullRequestReview ? <IssuePullRequestLinks products={reviews} /> : null}
        <span>{copy.bannerMeta.join("  ·  ")}</span>
        <ActivityHoursStartMessage copy={copy} issue={issue} start={activityHoursStart} />
        {checkError ? <p role="alert">{checkError}</p> : null}
      </div>
    </InlineBanner>
  );
}

/**
 * Slim, inline (not sticky) strip anchored directly above the reply composer.
 * Mirrors the banner's monitor state and reminds the reader that replying wakes
 * the agent early (PAP-14557 decisions 2 + wireframe 02).
 */
export function IssueMonitorComposerStrip({
  issue,
  hasActiveRun = false,
  onCheckNow = null,
  checkingNow = false,
  onRetryNow = null,
  retryingNow = false,
  workProducts,
  checkError,
  activityHoursStart,
  className,
}: IssueMonitorSurfaceProps & { className?: string }) {
  const reviews = getIssuePullRequests(workProducts).filter(pullRequestNeedsReview);
  const copy = useMonitorSurfaceCopy(issue, reviews.length, hasActiveRun);
  if (!copy || copy.action === "provider-limit") return null;

  return (
    <div
      role="note"
      data-testid="issue-monitor-composer-strip"
      className={cn("rounded-lg border border-border bg-muted/30 px-3 py-2", className)}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          <Clock className={cn("mt-0.5 h-4 w-4 shrink-0", issue.displayStatus === "monitoring" ? "text-(--status-task-icon-monitoring)" : "text-muted-foreground")} aria-hidden="true" />
          <div className="flex min-w-0 flex-col gap-2">
            <div className="text-sm font-medium text-foreground">{copy.stripTitle}</div>
            {copy.pullRequestReview ? <IssuePullRequestLinks products={reviews} /> : null}
            <div className="text-xs text-muted-foreground">{copy.stripMeta.join(" · ")}</div>
          </div>
        </div>
        <SurfaceAction copy={copy} issue={issue} activityHoursStart={activityHoursStart} onCheckNow={onCheckNow} checkingNow={checkingNow} onRetryNow={onRetryNow} retryingNow={retryingNow} />
      </div>
      {!copy.automaticChecksPaused ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          {copy.pullRequestReview && copy.executionWait
            ? "Review on GitHub while the current run finishes saving its work."
            : copy.pullRequestReview
            ? "Review on GitHub, then check status to have the agent verify the result."
            : copy.action === "activity-hours"
            ? "You can keep sending instructions. The agent reads them when the work starts."
            : copy.workspaceWait || copy.executionWait
            ? "You can keep sending instructions while the agent waits."
            : "Sending a reply wakes the agent now — before the scheduled check."}
        </p>
      ) : null}
      <ActivityHoursStartMessage copy={copy} issue={issue} start={activityHoursStart} className={cn("mt-1.5 text-sm", activityHoursStart?.error && "text-destructive")} />
      {checkError ? <p role="alert" className="text-sm text-destructive">{checkError}</p> : null}
    </div>
  );
}
