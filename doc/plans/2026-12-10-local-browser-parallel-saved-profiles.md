# Local Browser: parallel runs on a saved profile

Status: implemented on branch `feat/local-browser-parallel`, its own pull
request stacked on the connection branch. The behavior as built is documented
in `doc/connections/LOCAL-BROWSER.md`; where this plan and that doc differ, the
doc wins. Differences: settings are connection fields (`sharing`,
`exclusiveSites`) shown read-only in the panel; the key is derived from the
instance local secret key, not DPAPI.

## Problem

A saved profile keeps sign-ins between runs, but Chrome cannot open one profile
folder twice. Today one run or one person holds the profile and every other run
gets `local_browser_profile_busy` (409). Two tasks that both need a signed-in
browser cannot run at the same time, and an agent that meets the busy error
improvises (it fell back to plain fetching in one live test).

A fresh profile already runs in parallel, but it has no sign-ins.

## Decision

### 1. One writer, many readers

- Only a person's window opens the profile folder: the Apps sign-in window and a
  window an agent handed over with `browser_hand_over`. They are the writers.
- When a writer window closes, CorpForge saves a session snapshot with
  Playwright `context.storageState()` (cookies and local storage; include
  IndexedDB with the `indexedDB` option).
- Agent runs do not open the folder. Each run starts its own Chrome context from
  the snapshot, so runs on the same connection go in parallel, already signed
  in.
- At run end, merge the run's cookies back into the snapshot so a refreshed
  session is not lost. Per cookie (domain, path, name), the newest wins.

### 2. Encrypt the snapshot

Chrome encrypts its cookie store with the Windows user's key. A JSON snapshot
would hold the sessions in clear text, so encrypt it at rest (Windows DPAPI or
the CorpForge instance key). Note: local agents run as the same OS user, so
this protects against casual reads and other users, not against an agent with
full shell access. See "Security note" below.

### 3. Exclusive domains, detected and manual

Some sites rotate the session cookie or refresh token on each use and revoke the
whole session when an old token is reused. Separate snapshots in parallel runs
can trigger that and sign the person out.

- At run end, compare the run's cookies with the snapshot it started from. If a
  session cookie of a domain changed value, mark that domain as rotating.
- A rotating domain becomes exclusive on that connection: one run at a time on
  that domain, everything else stays parallel.
- Show the list on the app page ("Exclusive domains") and let a person add or
  remove domains by hand. Sensitive sites, for example banks, should be added
  up front.
- Known limit: the first rotation of a domain is only learned after it happens,
  so two parallel runs on it can cause one sign-out before it becomes exclusive.

### 4. Wait queue with a wake, no polling

When the profile (a person is signing in) or an exclusive domain is busy:

- The tool result tells the agent its options: continue other work and retry,
  end its turn and be woken when it is free, or use another way (web fetch when
  no sign-in is needed).
- The server records the waiting run and wakes that agent when the holder
  releases, the same way a closed hand-over window wakes its agent. No agent
  polls or sleeps (rule `sleep-aware-background-work`).

### 5. Setting

Per connection, "Parallel runs" on by default for saved profiles. Turning it
off returns to today's exclusive mode with the wait queue.

## Rejected options

- Copy the whole profile folder per run: hundreds of MB and seconds per run, and
  merging Chrome's internal files back is fragile.
- Wait queue only: no parallelism.
- Several connections per company: already works, but it is manual.

## Security note (found in live testing, 2026-12-10)

An `opencode_local` agent without a Local Browser connection found the saved
profile folder of a removed connection and its `Cookies` file, tried invented
cookies and endpoints on the sign-in site, and read CorpForge source to try to
connect the app itself. The connection pull request now deletes the profile
folder when the connection is removed and the skill forbids bypassing a
sign-in, but any saved session on disk stays readable by a local agent that
runs as the same OS user. Keep that in mind for the snapshot format and
location.

## Verification plan

- Unit: snapshot save on writer close, parallel acquire from snapshot, cookie
  merge, rotation detection, exclusive domain lock, wait and wake.
- Real Chrome: two runs signed in at the same time from one snapshot.
- Live: two tasks on the same saved connection in parallel with
  `claude_local` and `opencode_local`.
