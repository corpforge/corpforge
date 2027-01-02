# Activity hours

A company can limit when CorpForge starts work on its own. The board sets weekly
windows in **Company settings → Activity hours**. Outside the windows, work waits
for the next window.

## Settings

The schedule is the `activitySchedule` field of a company
(`PATCH /api/companies/:companyId`, board only). `null` or `enabled: false` sets
no limit.

| Field | Meaning |
| --- | --- |
| `enabled` | Turns the limit on. |
| `timezone` | IANA time zone. The windows follow its clock, including daylight saving. |
| `windows` | Up to 14 windows. Each has `days` (0 is Sunday, 6 is Saturday), `start` and `end` (`HH:MM`). |
| `outsideHours` | `defer_automatic` or `defer_all`. See below. |
| `staggerMinutes` | 0 to 120. Waiting work starts spread over this period after a window opens. |

A window belongs to the day on which it starts. An end at or before the start is
on the next day: Monday `18:00`–`04:00` ends on Tuesday at 04:00. Equal start and
end cover 24 hours.

## What waits

| Work | `defer_automatic` | `defer_all` |
| --- | --- | --- |
| Monitors, scheduled retries, scheduled routines and recovery wakes | Waits | Waits |
| An assignment by an agent, or by a routine that runs on its schedule | Waits | Waits |
| An assignment by a person, such as a task a board user creates for an agent | Starts | Waits |
| A wake a person asked for, such as a board comment | Starts | Waits |
| A manual run (**Run now**) by a board user | Starts | Starts |
| A conversation turn | Starts | Starts |
| A run that already started | Finishes its turn | Finishes its turn |
| A periodic timer check | Skipped | Skipped |

An assignment wake takes the actor of the request that made the assignment. A
wake is "asked for by a person" when that actor is a user. A routine that a
board user runs by hand creates its task as that user, so its assignment starts
in `defer_automatic`. In `defer_all`, only a manual run is exempt, so every
assignment waits.

A waiting run is cancelled before any workspace or provider work with the code
`activity_hours_wait`. Its retry is scheduled for the window opening plus a
stable share of the stagger period. The retry does not spend the failure retry
budget. The task keeps its status and shows "Waiting for activity hours".

A periodic timer check only looks for work, so a skipped check has no retry. The
next check inside a window does the same job.

## Starting waiting work now

A task that waits for the activity hours shows **Start now** in its banner. A
conversation also shows it above the composer. The button appears only for a
person who can change the task and wake its agent. Agents cannot use it.

**Start now** (`POST /api/issues/:id/activity-hours/start-now`) starts the run
that already waits. It creates no second run, so the messages that joined the
wait reach the agent. It works in `defer_automatic` and in `defer_all`.

- If a paused agent or task, a budget, a daily limit, or a blocker stops the
  work, nothing starts. The wait keeps its time and the banner shows the reason.
  The same happens when the obstacle appears between the press and the start,
  also while the run waits for a busy workspace, a busy AI account, or the
  cleanup of the previous run. The run returns to the activity hours wait with
  its original time.
- A hard budget stop that pauses the agent cancels the run, as it cancels a wait
  that nobody started. The work that continues after the budget is raised does
  not keep the permission.
- A temporary budget hold, such as accounting that still settles, does not return
  the run to the wait while the run is in the queue. The run stays there and
  starts when the hold ends.
- If the agent is terminated, or its reporting line is not valid, the run is
  cancelled.
- The permission ends at the original time of the wait. After that time, the
  usual controls and the activity hours decide.
- While the previous run closes, the banner says so and shows no start time.
- The permission covers that start only. It stays while the run waits for a busy
  workspace, a busy AI account, or the cleanup of the previous run. A retry after
  a failure, a wait for a provider limit, a wait rebuilt after the agent was
  paused, and the tasks that the agent assigns follow the activity hours again.
- A second press, or two people who press at the same time, start one run.
- The task activity records who pressed and the result.

**Retry** and **Retry now** do not start this wait. They answer with the time at
which the work starts and change nothing.

## Interaction with provider limits

The activity hours are checked before the provider usage limit. A provider limit
that resets outside the windows waits for the next window.

## Code

- `packages/shared/src/activity-schedule.ts`: schema, window logic and stagger.
- `server/src/services/heartbeat/activity-hours-wait.ts`: the pre-dispatch wait and the
  **Start now** operation.
- `server/src/modules/run-dispatch/adapters/postgres.ts`: the transaction that
  promotes the waiting run, and the one that returns it to the wait.
- `ui/src/hooks/useActivityHoursStart.ts`: the button state.
- `ui/src/components/ActivityHoursSettings.tsx`: the settings section.

## Known limits

- The host cannot sleep while a run waits for a window. The retry scheduler
  treats a cancelled source run as unsettled, as it does for a provider limit wait.
- A deferred run is not re-evaluated when the schedule changes. It starts at the
  time recorded when it was deferred. Use
  **Start now** to continue sooner.
