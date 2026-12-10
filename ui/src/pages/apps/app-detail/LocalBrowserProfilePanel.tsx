import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LocalBrowserWindowState, ToolConnection } from "@corpforge/shared";
import { localBrowserApi } from "@/api/local-browser";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";

function windowSummary(state: LocalBrowserWindowState["window"]): string {
  if (state.state === "person") {
    const closesAt = new Date(state.closesAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return `The sign-in window is open on the computer that runs CorpForge. It closes by itself at ${closesAt}.`;
  }
  if (state.state === "run") return "An agent run is using the saved profile. You can open the window after the run finishes.";
  return "The sign-in window is closed.";
}

type SavedState = Extract<LocalBrowserWindowState, { profile: "saved" }>;

function sharingSummary(state: SavedState): string {
  if (state.sharing === "one") return "One run or person uses the saved profile at a time; the others wait and are woken when it is free.";
  return "Runs use the saved sign-ins at the same time, each in its own browser.";
}

function ExclusiveSites({ sites }: { sites: SavedState["exclusiveSites"] }) {
  if (!sites.listed.length && !sites.detected.length) return null;
  return (
    <div className="space-y-1 text-sm">
      <p>One browser at a time uses these sites:</p>
      <ul className="list-disc space-y-0.5 pl-5">
        {sites.listed.map(site => <li key={`listed-${site}`}>{site}</li>)}
        {sites.detected.map(site => (
          <li key={`detected-${site}`}>
            {site} <span className="text-muted-foreground">(changes its sign-in on each use)</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Local Browser with a saved profile: a person opens a visible Chrome window
 * on the CorpForge computer and signs in to the sites agents will use.
 */
export function LocalBrowserProfilePanel({
  connection,
  canConfigure,
}: {
  connection: ToolConnection;
  canConfigure: boolean;
}) {
  const queryClient = useQueryClient();
  const queryKey = ["local-browser-window", connection.companyId, connection.id];
  const state = useQuery({
    queryKey,
    queryFn: () => localBrowserApi.window(connection.companyId, connection.id),
    refetchOnWindowFocus: true,
  });
  const view = useQueryView(state);
  const refresh = (next: LocalBrowserWindowState) => queryClient.setQueryData(queryKey, next);
  const open = useMutation({
    mutationFn: () => localBrowserApi.open(connection.companyId, connection.id),
    onSuccess: refresh,
  });
  const close = useMutation({
    mutationFn: () => localBrowserApi.close(connection.companyId, connection.id),
    onSuccess: ({ closed: _closed, ...next }) => refresh(next),
  });
  const failure = open.error ?? close.error;

  return (
    <section className="space-y-4" aria-labelledby={`local-browser-profile-${connection.id}`}>
      <h2 id={`local-browser-profile-${connection.id}`} className="text-lg font-semibold">Browser profile</h2>
      {view.kind === "error" ? (
        <QueryErrorState
          error={state.error}
          action="load the browser profile"
          onRetry={view.retry}
          retrying={view.isFetching}
        />
      ) : null}
      {state.data?.profile === "fresh" ? (
        <p className="text-sm text-muted-foreground">
          Each run starts Chrome with a fresh profile that is deleted when the run ends. To let agents use sites you
          sign in to, reconnect this app and choose a saved profile.
        </p>
      ) : null}
      {state.data?.profile === "saved" ? (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Agents use a Chrome profile saved on the computer that runs CorpForge, so sign-ins and cookies stay between
            runs. Open the window, sign in to the sites agents need, then close it.
          </p>
          <p className="text-sm text-muted-foreground">
            Every agent with this connection uses these sign-ins, and agents that run on this computer can read the
            profile folder. Keep accounts you do not want agents to use out of this profile. Removing the connection
            deletes the profile.
          </p>
          <p className="text-sm">{sharingSummary(state.data)}</p>
          <ExclusiveSites sites={state.data.exclusiveSites} />
          <p role="status" className="text-sm">{windowSummary(state.data.window)}</p>
          {failure ? (
            <p role="alert" className="text-sm text-destructive">
              {failure instanceof Error && failure.message
                ? failure.message
                : "Could not change the browser window. Try again."}
            </p>
          ) : null}
          {canConfigure ? (
            <div className="flex justify-end gap-2">
              {state.data.window.state === "person" ? (
                <Button size="sm" variant="outline" disabled={close.isPending} onClick={() => close.mutate()}>
                  Close sign-in window
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={open.isPending || state.data.window.state === "run"}
                  onClick={() => open.mutate()}
                >
                  Open sign-in window
                </Button>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">A connection manager can open the sign-in window.</p>
          )}
        </div>
      ) : null}
    </section>
  );
}
