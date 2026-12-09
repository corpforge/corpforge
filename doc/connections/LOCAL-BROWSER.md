# Local Browser

Local Browser lets agents open, read and use web pages in a Google Chrome
window on the computer that runs CorpForge. It is meant for checking local apps
(`localhost`) and other supervised browser work. It needs no account and no
credential; the connection only records which agents may use it.

This first slice gives each agent run a **fresh** browser. A persistent,
per-company profile with saved logins and a "sign in and confirm" hand-off is
planned as a follow-up.

## Connect

1. In **Apps**, choose **Local Browser** and **Use Chrome on this computer**.
2. Select the agents that may use it and review the action permissions.
3. Google Chrome must be installed on the computer that runs CorpForge.

The connection is refused on public deployments (`deploymentExposure: public`).

## Actions

| Action | Risk | Behavior |
| --- | --- | --- |
| `browser_navigate` | write | Opens an http(s) URL, starting the run's browser if needed. Returns URL and title. |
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
- **In-memory profile.** The browser uses a new context with no cookies or
  history; nothing survives `browser_close`.
- **Closes on events, never on a timer.** The browser closes when the agent
  calls `browser_close`, when the run's `heartbeat.run.status` live event reports
  `succeeded`, `failed`, `cancelled`, `timed_out` or `interrupted`, when Chrome
  exits, or when the server shuts down. The live-event listener exists only
  while a browser is open.
- **Crash recovery.** Each browser's process id is written to the instance's
  local service registry (`profileKind: local-browser`). At startup
  (`orphan_reaping`) CorpForge stops a recorded browser only if its command line
  still shows a Playwright-started Chrome (`--remote-debugging-pipe` and a
  `playwright_chromiumdev_profile` folder), so a reused process id is never
  killed. Records are removed once handled; a browser that cannot be stopped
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
  open), actions and errors, orphan cleanup safety, Chrome environment.
- `server/src/__tests__/local-browser-connection.test.ts`: real database and
  gateway with a fake launcher: credential-free connection, tool delivery, a
  governed call reaching the run's browser, closing on run end, refusing public
  deployments.
- `server/src/__tests__/local-browser-chrome.test.ts`: the installed Chrome,
  headless, against a local page: navigate, snapshot, type, click, screenshot,
  console, close and process exit. Reported as skipped with the reason on a
  machine without Chrome.
