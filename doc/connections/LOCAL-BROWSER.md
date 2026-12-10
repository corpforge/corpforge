# Local Browser

Local Browser lets agents open, read and use web pages in a Google Chrome
window on the computer that runs CorpForge. It is meant for checking local apps
(`localhost`) and other supervised browser work. It needs no account and no
credential; the connection only records which agents may use it.

Each connection chooses a **browser profile**: a fresh one per run (default)
or a saved one that keeps sign-ins between runs.

## Connect

1. In **Apps**, choose **Local Browser** and **Use Chrome on this computer**.
2. Choose the **Browser profile** (`methodConfig.profile`):
   - `fresh` (default): every run starts with no cookies or history.
   - `saved`: runs reuse one Chrome profile kept at
     `<instance>/local-browser/profiles/<connectionId>/`.
3. Select the agents that may use it and review the action permissions.
4. Google Chrome must be installed on the computer that runs CorpForge.

The connection is refused on public deployments (`deploymentExposure: public`).

## Saved profile and sign-in window

With a saved profile, the app page shows **Browser profile** with an
**Open sign-in window** button. It opens a visible Chrome window on the saved
profile on the computer that runs CorpForge, so a person can sign in to the
sites agents need. Closing that Chrome window, or **Close sign-in window**,
releases the profile.

- **One holder at a time.** Chrome cannot share a profile folder, so the saved
  profile is held by either one agent run or one person. An agent call while a
  person holds it, or opening the window while a run holds it, returns
  `local_browser_profile_busy` (409). Chrome already using the folder from
  outside CorpForge returns `local_browser_profile_in_use` (409).
- **The window closes itself after 30 minutes** through the shared work
  scheduler, so a forgotten window cannot block agents.
- Routes (board only, company-scoped, mutations logged as
  `tool_app.local_browser_window_opened` / `_closed`):
  `GET|POST|DELETE /api/companies/:companyId/tools/apps/:connectionId/local-browser-window`.
  `GET` needs `connections:read`; `POST` and `DELETE` need
  `connections:configure`. A fresh-profile connection returns
  `local_browser_profile_not_saved` (409) on `POST`.
- No database table: the folder is derived from the connection id, and the
  disk is the source of truth. Deleting the connection does not delete the
  folder yet.

### When an agent meets a sign-in

No connector-specific wait exists; the agent uses the task's normal human-input
path. Every `browser_navigate` result carries `profile` (`fresh` or `saved`) and
a `signIn` note telling the agent never to ask for a password and how a person
signs in for that profile mode. The expected sequence is:

1. The agent finds a sign-in page it cannot pass, calls `browser_close`, saves
   a `human_only` interaction with `continuationPolicy: "wake_assignee"` that
   points the person to **Open sign-in window**, and leaves the task
   `in_review`. Its run ends, which also releases the profile.
2. The person opens the sign-in window, signs in, closes it and answers the
   card.
3. CorpForge wakes the agent; the new run's browser starts on the saved
   profile, already signed in.

Validated live on Windows with `claude_local` and `opencode_local` against a
local sign-in page whose password only the person knew: both agents asked
without guidance, and both finished the task after the answer.

## Actions

| Action | Risk | Behavior |
| --- | --- | --- |
| `browser_navigate` | write | Opens an http(s) URL, starting the run's browser if needed. Returns URL, title, `profile` and a `signIn` note. |
| `browser_snapshot` | read | URL, title and the page's accessibility tree (roles and names), up to 60,000 characters. |
| `browser_click` | write | Clicks the first element matching a Playwright selector. |
| `browser_type` | write | Replaces an input's text; `submit` presses Enter. |
| `browser_screenshot` | read | Saves a PNG under `<instance>/local-browser/screenshots/<runId>/` and returns its path. |
| `browser_console` | read | The last 200 console messages and uncaught page errors. |
| `browser_close` | write | Closes the run's browser. |

There is no script evaluation, file upload or download, or access to the
user's own Chrome profile. Each call is bounded by the gateway's 30-second
native-provider budget.

## Lifecycle

- **One browser per heartbeat run**, kept in the server process. Concurrent
  first calls share one launch. Another agent or company cannot use it.
- **Fresh profile.** The browser uses a new context with no cookies or
  history; nothing survives `browser_close`. A saved profile keeps its folder
  after the browser closes.
- **A run's browser closes on events, never on a timer.** It closes when the agent
  calls `browser_close`, when the run's `heartbeat.run.status` live event reports
  `succeeded`, `failed`, `cancelled`, `timed_out` or `interrupted`, when Chrome
  exits, or when the server shuts down. The live-event listener exists only
  while a browser is open.
- **Crash recovery.** Each browser's process id is written to the instance's
  local service registry (`profileKind: local-browser`). At startup
  (`orphan_reaping`) CorpForge stops a recorded browser only if its command line
  still shows a Playwright-started Chrome (`--remote-debugging-pipe` and a
  `playwright_chromiumdev_profile` or `local-browser/profiles/<uuid>` folder),
  so a reused process id is never killed. Records are removed once handled; a browser that cannot be stopped
  keeps its record for the next start.
- **Headless.** The window is visible by default. Set
  `CORPFORGE_LOCAL_BROWSER_HEADLESS=true` to hide it.

## Runtime dependency

`playwright-core` (exact version, no bundled browser download) drives the
installed Chrome (`channel: "chrome"`) over a pipe; no debugging port is opened.
The process id is read from Chrome itself over that pipe
(`SystemInfo.getProcessInfo`).

- **Cost.** Work happens only during an agent's browser action. Idle cost is
  zero: no polling, no scheduled scan, no listener.
- **Failure.** A missing Chrome returns `local_browser_chrome_missing` (503).
  Other launch failures return `local_browser_launch_failed` with the original
  error kept as the cause for logs. Selector and navigation timeouts return
  `local_browser_timeout` (504).
- **Windows profile folder.** Chrome 136+ refuses its debugging pipe when the
  profile looks like the default one. Chrome derives that default from
  `USERPROFILE`, so when CorpForge runs with a different `USERPROFILE`, Chrome
  would fail to start. The launcher gives Chrome the account's real profile
  folder (`os.userInfo().homedir`). This was reproduced under the test harness
  and is covered by `chromeEnvironment` tests.

## Tests

- `server/src/__tests__/local-browser.test.ts`: catalog identity and risk,
  sessions (one per run, ownership, run-end and exit cleanup, listener only while
  open), actions and errors, orphan cleanup safety, Chrome environment, saved
  profiles (one holder, person window deadline and manual close).
- `server/src/__tests__/local-browser-connection.test.ts`: real database and
  gateway with a fake launcher: credential-free connection, tool delivery, a
  governed call reaching the run's browser, repeated actions running again,
  closing on run end, the saved profile chosen at setup shared with the sign-in
  window, refusing public deployments.
- `server/src/__tests__/local-browser-chrome.test.ts`: the installed Chrome,
  headless, against a local page: navigate, snapshot, type, click, screenshot,
  console, close and process exit; a single-page app rendering before the first
  snapshot; a cookie surviving two runs on a saved profile and not on a fresh
  one. Reported as skipped with the reason on a machine without Chrome.
- `ui/src/pages/apps/app-detail/LocalBrowserProfilePanel.test.tsx`: the panel
  for fresh and saved profiles, open and close, a run holding the profile,
  server errors and read-only viewers.
