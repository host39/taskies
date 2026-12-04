# Recurring Tasks

Recurring tasks (issue #6) follow [Tasks.org](https://tasks.org/docs/recurrence). The rules live in `packages/domain/src/recurrence` and reach the web app through `@taskies/wasm`.

The one rule that matters most: **pressing Done on a recurring task never deletes it, copies it, or shows it crossed out.** The same task moves to its next date at once and stays open. The undo toast says "Rescheduled to Mon 7 Dec" and Undo puts the old date back.

## Sources

| Source | What it settles |
| --- | --- |
| [Tasks.org recurrence docs](https://tasks.org/docs/recurrence) | Intervals, weekly weekdays, end conditions, due date required, repeat from completion (the haircut example) |
| [`RepeatTaskHelper.kt`](https://github.com/tasks/tasks/blob/main/kmp/src/commonMain/kotlin/com/todoroo/astrid/repeats/RepeatTaskHelper.kt) | Next date, COUNT, UNTIL, monthly clamp, start date shift, undo |
| [`TaskCompleter.kt`](https://github.com/tasks/tasks/blob/main/kmp/src/commonMain/kotlin/org/tasks/service/TaskCompleter.kt) | Completing a recurring task and its subtasks |
| [`Recur.jvm.kt`](https://github.com/tasks/tasks/blob/main/kmp/src/jvmCommonMain/kotlin/org/tasks/repeats/Recur.jvm.kt) | Rules expand with ical4j (RFC 5545) |
| [`Recur.kt`](https://github.com/tasks/tasks/blob/main/kmp/src/commonMain/kotlin/org/tasks/repeats/Recur.kt) | Rule parts, part order when written, `COUNT=-1` and empty `BYDAY` cleanup |
| [`TaskExtensions.kt`](https://github.com/tasks/tasks/blob/main/kmp/src/commonMain/kotlin/org/tasks/data/TaskExtensions.kt) | `setDueDateAdjustingHideUntil`: how the start date moves |
| [`Migrations.kt`](https://github.com/tasks/tasks/blob/main/app/src/main/java/org/tasks/db/Migrations.kt) (84 to 85) | `FROM=COMPLETION` moved out of the rule into its own column |
| [`iCalendar.kt`](https://github.com/tasks/tasks/blob/main/kmp/src/commonMain/kotlin/org/tasks/caldav/iCalendar.kt), [`iCalendarMerge.kt`](https://github.com/tasks/tasks/blob/main/kmp/src/commonMain/kotlin/org/tasks/caldav/iCalendarMerge.kt) | What goes to CalDAV |
| [`RepeatRuleToString.kt`](https://github.com/tasks/tasks/blob/main/kmp/src/commonMain/kotlin/org/tasks/repeats/RepeatRuleToString.kt), [`BasicRecurrenceDialog.kt`](https://github.com/tasks/tasks/blob/main/app/src/main/java/org/tasks/repeats/BasicRecurrenceDialog.kt) | The summary text and the "Does not repeat" menu |

## Model

| Field | Meaning |
| --- | --- |
| `Task.recurrence` | `{ rule, fromCompletion }`, absent for a one-off task |
| `rule` | An RRULE value (RFC 5545) in canonical form, for example `FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH` |
| `fromCompletion` | Repeat after completion instead of from the due date |
| `Task.start` | Start date (Tasks.org's "hide until"), a `Due` like the due date |

Both new fields use `#[serde(default)]`, so stored tasks keep loading. The canonical rule writes parts in Tasks.org's order (`FREQ`, `WKST`, `UNTIL`, `COUNT`, `INTERVAL`, `BYMONTHDAY`, `BYDAY`), weekdays Monday first, and leaves out `INTERVAL=1`.

## Supported Rules

| Part | Values |
| --- | --- |
| `FREQ` | `MINUTELY`, `HOURLY`, `DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY` |
| `INTERVAL` | 1 to 10000 |
| `BYDAY` | Weekdays; in monthly rules with an ordinal from 1 to 5 or -5 to -1 (`2TU`, `-1FR`) |
| `BYMONTHDAY` | 1 to 31 or -31 to -1, monthly rules only |
| `COUNT` | 1 to 10000 |
| `UNTIL` | `YYYYMMDD` or `YYYYMMDDTHHMMSS[Z]` |
| `WKST` | A weekday; weeks start on Monday without it |

Anything else (`SECONDLY`, `BYMONTH`, `BYSETPOS`, `BYHOUR`, `RSCALE`, unknown parts, `COUNT` together with `UNTIL`) is rejected with a `DomainError` on the `recurrence` field that names the part. `BYDAY` on a daily or yearly rule is kept in the text but ignored, as Tasks.org does.

## Behaviour Confirmed in Tasks.org

| Topic | Behaviour |
| --- | --- |
| Done | The task gets its next due date, `completedAt` stays empty, status stays open |
| Due date required | Setting a recurrence on a task without a due date makes it due today |
| From due date | The next date counts from the due date |
| After completion | The next date counts from the completion date, at the due time of day for daily and longer repeats; minute and hour repeats count from the completion time |
| Overdue | Missed dates are not skipped: a daily task due 3 days ago moves to 2 days ago |
| Weekly, chosen days | From the due date: RFC 5545 expansion. After completion: skip `INTERVAL - 1` weeks, then the next chosen weekday |
| Monthly, same day | The 31st becomes the last day of a shorter month |
| Monthly, nth or last weekday | `BYDAY=2TU`, `BYDAY=-1FR`; months without a fifth weekday are skipped |
| Monthly, last day | `BYMONTHDAY=-1` |
| Minutes and hours | Clock arithmetic on the due date and time |
| `COUNT` | Lowered by one on every completion; completing at `COUNT=1` ends the series |
| `UNTIL` | A next date after it ends the series; an `UNTIL` date covers the whole day for a timed task |
| Series ended | The task completes like a one-off task and keeps its rule |
| Start date | Equal to the due date: stays equal. Otherwise it moves by the same number of days (by the same time span for minute and hour repeats) |
| Subtasks | Completing a recurring parent completes its subtasks and then reopens them all for the next occurrence; recurring subtasks move to their own next dates |
| Unreadable rule | The task completes normally |
| Undo | Puts back the old due date, start date and `COUNT` (the web app's undo restores the previous task) |
| CalDAV | Tasks.org writes the plain RRULE; "repeat after completion" stays local |

## Choices Where Tasks.org Is Unclear

| Topic | Choice |
| --- | --- |
| `FROM=COMPLETION` wire form | Older Tasks.org (and Astrid) kept `;FROM=COMPLETION` inside the rule; current Tasks.org keeps it in its own column and never sends it. `parseRrule` reads the legacy part, `toRrule` writes the plain rule, like current Tasks.org |
| Monthly on the 31st | Tasks.org checks the month `INTERVAL` months after the start and clamps to its last day. Taskies walks months from the start and clamps the anchor in each, which gives the same dates in every ordinary case and the correct date when `BYMONTHDAY` is later in the current month |
| Drift after clamping | A plain `FREQ=MONTHLY` from 31 January goes 28 February, then 28 March, as in Tasks.org. The monthly preset adds `BYMONTHDAY` for days 29 to 31 so the series returns to the 31st |
| 29 February yearly | ical4j's handling is not documented; Taskies moves to 28 February in other years (`FREQ=YEARLY;INTERVAL=4` stays on 29 February) |
| Recurring subtask of a one-off parent | Tasks.org moves the subtask and then reopens the parent, so the parent cannot stay done. Taskies completes the whole tree when the parent does not repeat |
| Clearing the due date | Also removes the recurrence, since a recurring task needs a due date |
| Minute and hour repeats | Need a due time; setting one without it is rejected |
| `UNTIL` with `Z` | Read as floating local time; Taskies dates have no time zone |
| Fifth weekday preset | Not offered; days 29 to 31 get "last weekday" instead |
| Completion count | Only `COUNT` is lowered; Taskies keeps no completion history yet |

## Floating Dates and Daylight Saving Time

Due dates and times are floating local values, as in CalDAV `DUE;VALUE=DATE` and Tasks.org. A task due at 09:00 stays at 09:00 across a daylight saving change. Minute and hour repeats add wall-clock time, so "every hour" from 01:30 is 02:30 even on a night when clocks skip that hour; the app shows it at the local time it names.

## Functions

| Domain (Rust) | WebAssembly | Purpose |
| --- | --- | --- |
| `recurrence::next` | `nextOccurrence` | Next due date after a completion, or none when the series ends |
| `tree::complete` | `completeTree` | Completes, or moves a recurring task; returns `{ changed, rescheduled }` |
| `tree::complete_forever` | `completeForever` | Removes the recurrence, then completes |
| `Task::set_recurrence` | `setRecurrence` | Sets or removes (`null`) a recurrence; due today when there is no due date |
| `Task::roll` | | The task moved to its next occurrence |
| `recurrence::describe` | `describeRecurrence` | "Every 2 weeks on Mon, Thu", "Every 4 weeks after completion" |
| `recurrence::presets` | `recurrencePresets` | The "Does not repeat" menu for a due date |
| `recurrence::occurrences` | `occurrences` | Due dates in a range for the calendar (#3), at most 1000 |
| `calendar::days` | `calendarDays` | Each day of a range with its tasks; later dates of a recurring task are `projected`, read-only markers, and skip days before today |
| `calendar::counts` | `calendarCounts` | Tasks per day, for the year view's heat map |
| `calendar::week`, `month`, `year` | `calendarRange` | The days a calendar view covers (week start Monday unless given) |
| `calendar::reschedule` | `rescheduleTask` | A calendar drop: the due date moves, keeping its time; the start date moves with it |
| `recurrence::parse_rrule` | `parseRrule` | Reads an RRULE from CalDAV |
| `recurrence::to_rrule` | `toRrule` | The RRULE value to write to CalDAV |

The `recurring` filter keyword matches tasks with a recurrence ([filters.md](./filters.md)).

## Presets

For a task due Friday 4 December 2026 the menu offers:

| Label | Rule |
| --- | --- |
| Every day | `FREQ=DAILY` |
| Every week on Fri | `FREQ=WEEKLY` |
| Every month on day 4 | `FREQ=MONTHLY` |
| Every month on the first Friday | `FREQ=MONTHLY;BYDAY=1FR` |
| Every year on 4 Dec | `FREQ=YEARLY` |

A date in the last 7 days of its month adds "the last Friday" (`BYDAY=-1FR`), and the last day of a month adds "the last day" (`BYMONTHDAY=-1`).
