# Task Defaults and Quick Add

Issue #8. New tasks start from defaults the user chooses, and the title understands a quick-add syntax. The rules live in `packages/domain/src/defaults/` and `packages/domain/src/quickadd/`; the web app calls them through `@taskies/wasm` (`resolveDefaults`, `parseQuickAdd`, `appDefaults`, `cleanDefaults`).

## Task Defaults

| Default | Taskies |
| --- | --- |
| Add new tasks to top | Not a default yet: new tasks go to the end of their list |
| List | `projectId` (global only), plus `sectionId` |
| Labels | `labels`; labels add up across levels |
| Priority | `priority` 1 to 4; app default 4 (none) |
| Start date | `start`: none, due date, due time, today, tomorrow, day after tomorrow, next week, in N days, day before due, week before due, N days before due |
| Start time | `startTime`: none or a time |
| Due date | `due`: none, today, tomorrow, day after tomorrow, next week (+7 days), in N days |
| Due time | `dueTime`: none or a time, applied to any due date without a time |
| Calendar | Not supported (no calendar integration) |
| Reminders | `reminders`: at start, when due, N minutes before due, when overdue; app default is none |
| Ring mode | `reminderMode`: `once`, `fiveTimes`, `nonstop` |
| Recurrence | `recurrence`: none or a rule |
| Repeats from | Part of the recurrence (`fromCompletion`) |
| Location, location reminder | Not yet: comes with location reminders (#7) |
| Notes | `notes`: a template |

Defaults apply only when a task is created, relative dates count from that day, a list's own values for new tasks win over the global defaults, and a value given while creating wins over both. "Next week" is today plus 7 days.

## Levels and Order

Highest first:

| Level | Where it comes from |
| --- | --- |
| Typed | What the user picked with the editor's chips |
| Quick add | Syntax in the title (`tomorrow`, `#Work`, `p1`) |
| Context | The view the task is added from: Today and an Upcoming day set the due date, a label page adds the label, a project or section page puts the task there |
| Project | The project's own defaults, then its parent projects' |
| Global | Settings, Task defaults |
| App | `TaskDefaults::app()`: Inbox, no labels, priority 4, no dates, no repeat, empty notes, no reminders, ringing once |

- Every field of `TaskDefaults` is optional; an absent field falls through to the next level, so "Reset to app defaults" stores an empty object. Dates and times have an explicit `none`, which a project uses to switch a global default off.
- Labels add up across every level except typed, where the chips show the full list and replace it.
- The default due time applies to a due date from the context, a default, or quick add without a time; a date picked in the editor is kept as picked.
- A repeat without a due date starts on its first matching day from today ("every month on the 1st" on 4 December is due 1 January).
- Start dates relative to the due date need one; without a due date there is no start date.
- Changing a default never changes existing tasks. Unknown project, section, and label ids (deleted since) are skipped.
- Sync backends (#4) are not involved yet. When they arrive, a backend that cannot store a field (priority, start date) drops it after `resolve`.

## Quick-Add Syntax

English only, case-insensitive. A token is recognised only as whole words: `Mayday`, `Todays`, and `bob@example.com` stay text. Only the first of each kind counts; later ones stay in the title. Clicking a highlight in the editor keeps it as text (the editor passes its range in `ignore`).

| Kind | Examples | Notes |
| --- | --- | --- |
| Project | `#Home`, `#Work Ops` | Longest existing name, spaces allowed. Your own lists win ties with shared lists. An unknown name stays text. |
| Section | `/Next Up` | In the project from the text, then the open project, then your own projects. A match in your own projects selects its project. |
| Label | `@bills`, `@deep work` | Longest existing name, else a new label named by the word, created with the task in the same undo step |
| Priority | `p1` to `p4` | |
| Date | `today`, `tod`, `tomorrow`, `tmr`, `monday`, `mon`, `on sat`, `next monday`, `this friday`, `next week`, `next month`, `weekend`, `in 3 days`, `in a week`, `dec 24`, `24 dec`, `24th of december`, `24/12`, `24/12/2027`, `2026-12-24` | A weekday is the next one after today; `this friday` may be today; `next week` is next Monday and `next month` the 1st; `24/12` reads day first, or month first when only that is valid; a date already past this year means next year |
| Time | `5pm`, `5:30pm`, `5 pm`, `17:00`, `at 9`, `noon` | A time alone is today, or tomorrow once it has passed |
| Repeat | `every day`, `daily`, `every weekday`, `every mon, thu`, `every 2 weeks`, `every other month`, `every month on the 1st`, `every 15th`, `every month on the last day`, `every 3 hours`, `every! 4 weeks` | `every!` repeats from the completion date; `at <time>` may follow |
| Start | `start dec 20`, `start tomorrow 9am` | Sets the start (hide until) date |

Ambiguous words need context: a month name needs a day number (`Call May` stays text, `may 3` is a date), and the short weekdays that are also words (`wed`, `sat`, `sun`) need `on`, `this`, `next`, `every`, or `start` before them.

Token ranges are character offsets in the domain and UTF-16 string indexes in `@taskies/wasm`.

## Storage

The web app keeps global defaults in the `settings` IndexedDB store (one row, id `settings`, added in version 4) and per-project defaults on the project (`Project.defaults`). Both sync with the rest of the user's data once sync exists (#4, #5).
