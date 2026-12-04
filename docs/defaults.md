# Task Defaults and Quick Add

Issue #8. New tasks start from defaults the user chooses, like the "Task defaults" settings in [Tasks.org](https://tasks.org/docs), and the title understands Todoist-style quick-add syntax. The rules live in `packages/domain/src/defaults/` and `packages/domain/src/quickadd/`; the web app calls them through `@taskies/wasm` (`resolveDefaults`, `parseQuickAdd`, `appDefaults`, `cleanDefaults`).

## Tasks.org Task Defaults

Read from the Tasks.org source (`tasks/tasks` on GitHub, `main` branch): the settings screen [`TaskDefaultsScreen.kt`](https://raw.githubusercontent.com/tasks/tasks/main/kmp/src/commonMain/kotlin/org/tasks/compose/settings/TaskDefaultsScreen.kt), where new tasks get them [`TaskCreator.kt`](https://raw.githubusercontent.com/tasks/tasks/main/app/src/main/java/com/todoroo/astrid/service/TaskCreator.kt), the constants in [`Task.kt`](https://raw.githubusercontent.com/tasks/tasks/main/data/src/commonMain/kotlin/org/tasks/data/entity/Task.kt), and the stored values in [`Preferences.kt`](https://raw.githubusercontent.com/tasks/tasks/main/app/src/main/java/org/tasks/preferences/Preferences.kt) and [`AppPreferences.kt`](https://raw.githubusercontent.com/tasks/tasks/main/kmp/src/commonMain/kotlin/org/tasks/preferences/AppPreferences.kt).

| Tasks.org setting | Tasks.org choices (app default first) | Taskies |
| --- | --- | --- |
| Add new tasks to top | on, off | Not a default yet: new tasks go to the end of their list |
| Default list | any list (default: the default list) | `projectId` (global only), plus `sectionId` |
| Default tags | any tags (none) | `labels`; labels add up across levels |
| Default priority | high, medium, low, none (low) | `priority` 1 to 4; app default 4 (none), as in Todoist |
| Default start date | none, due date, due time, day before due, week before due | `start`: the same, plus today, tomorrow, day after tomorrow, next week, in N days, N days before due |
| Start time | not a separate setting | `startTime`: none or a time |
| Default due date | none, today, tomorrow, day after tomorrow, next week (+7 days) | `due`: the same, plus in N days |
| Due time | Tasks.org uses a default reminder time (18:00) for all-day tasks | `dueTime`: none or a time, applied to any due date without a time |
| Default calendar | a device calendar | Not supported (no calendar integration) |
| Default reminders | at start, when due, when overdue (all three on), plus "X before", random | `reminders`: at start, when due, N minutes before due, when overdue; app default is Tasks.org's three |
| Default ring mode | once, five times, nonstop (once) | `reminderMode`: `once`, `fiveTimes`, `nonstop` |
| Default recurrence | any rule (none) | `recurrence`: none or a rule |
| Repeats from | due date, completion date | Part of the recurrence (`fromCompletion`) |
| Default location, location reminder | a place; on arrival or departure | Not yet: comes with location reminders (#7) |
| Notes | none | `notes`: a template |

Behaviour matched from `TaskCreator.create`: defaults apply only when a task is created, relative dates count from that day, a list's own values for new tasks (Tasks.org's "values for new tasks" of a filter) win over the global defaults, and a value given while creating wins over both. Tasks.org's "next week" is today plus 7 days, and so is Taskies' default.

## Levels and Order

Highest first:

| Level | Where it comes from |
| --- | --- |
| Typed | What the user picked with the editor's chips |
| Quick add | Syntax in the title (`tomorrow`, `#Work`, `p1`) |
| Context | The view the task is added from: Today and an Upcoming day set the due date, a label page adds the label, a project or section page puts the task there |
| Project | The project's own defaults, then its parent projects' |
| Global | Settings, Task defaults |
| App | `TaskDefaults::app()`: Inbox, no labels, priority 4, no dates, no repeat, empty notes, reminders at start, when due and when overdue, ringing once |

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
| Project | `#Home`, `#Work Ops` | Longest existing name, spaces allowed; an unknown name stays text |
| Section | `/Next Up` | In the project from the text, else the view's, else any project (which then sets the project) |
| Label | `@bills`, `@deep work` | Longest existing name, else a new label named by the word, created with the task in the same undo step |
| Priority | `p1` to `p4` | |
| Date | `today`, `tod`, `tomorrow`, `tmr`, `monday`, `mon`, `on sat`, `next monday`, `this friday`, `next week`, `next month`, `weekend`, `in 3 days`, `in a week`, `dec 24`, `24 dec`, `24th of december`, `24/12`, `24/12/2027`, `2026-12-24` | A weekday is the next one after today; `this friday` may be today; `next week` is next Monday and `next month` the 1st, as in Todoist; `24/12` reads day first, or month first when only that is valid; a date already past this year means next year |
| Time | `5pm`, `5:30pm`, `5 pm`, `17:00`, `at 9`, `noon` | A time alone is today, or tomorrow once it has passed |
| Repeat | `every day`, `daily`, `every weekday`, `every mon, thu`, `every 2 weeks`, `every other month`, `every month on the 1st`, `every 15th`, `every month on the last day`, `every 3 hours`, `every! 4 weeks` | `every!` repeats from the completion date, as in Todoist; `at <time>` may follow |
| Start | `start dec 20`, `start tomorrow 9am` | Sets the start (hide until) date |

Ambiguous words need context: a month name needs a day number (`Call May` stays text, `may 3` is a date), and the short weekdays that are also words (`wed`, `sat`, `sun`) need `on`, `this`, `next`, `every`, or `start` before them.

Token ranges are character offsets in the domain and UTF-16 string indexes in `@taskies/wasm`.

## Storage

The web app keeps global defaults in the `settings` IndexedDB store (one row, id `settings`, added in version 4) and per-project defaults on the project (`Project.defaults`). Both sync with the rest of the user's data once sync exists (#4, #5).
