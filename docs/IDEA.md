# Taskies: The Idea

## The Idea

Build a self-hostable daily to-do list for every screen, with the task management and UI strengths of [Tasks.org](http://Tasks.org) and the reliable, unobtrusive background sync of Todoist. It is the place to capture and complete everyday work, whether a reminder, a recurring chore or a next step in a longer project. Neither a single backend nor the wider host39 suite should be a prerequisite. Taskies is for day-to-day execution, Milestones for long-term planning and Habits for recording behavior. These tools should feel seamlessly connected when enabled, and each must still be useful on its own.

[Product requirements](./product/requirements.md) hold the detail and map each requirement to code and issues.

## Who Uses It

| Role | May |
| --- | --- |
| Person with no server | Use every local task feature offline |
| Account holder | Sync their data through servers they connect, and share a list |
| List owner, editor, viewer | Manage, change or only see a shared list ([roles](./sync.md#shared-lists)) |
| Operator and administrator | Host the server, choose sign-in methods and approve accounts |

## What It Does

1. A person must be able to start on the web, Linux or Android without a server and connect one later.
2. A person must be able to create a task, place it in a list or project, add an attachment, set a reminder or make it recur, as ordinary task operations that need no knowledge of the backend.
3. Quick capture must reach a focused input without opening the full app (home screen or Quick Settings on Android, a global shortcut on desktop), apply the normal defaults, and return the person to what they were doing.
4. The app must organize work with projects, sections, subtasks, labels, filters, search and several views.
5. Reminders must reach the person on phone and desktop.
6. A person must be able to track time on a task.
7. A change on one screen must appear on the others in the background, without opening the app to force sync.
8. When sync cannot complete, the person must be able to tell captured work from work that reached their other devices.
9. A person must be able to sync with a backend of their choice, including CalDAV and EteSync.
10. A person must be able to back up and restore their data.
11. A person must be able to pull a whole Milestones project, or one chosen task or subtask, into a Taskies project they select, with completion and time tracking on linked work.
12. A scheduled habit must be able to appear as a due task.
13. AI assistants must be able to read and add tasks for the person, and an optional AI helper must ask before deleting or changing many tasks.

## Rules

- Completing a recurring task advances its schedule. The activity never disappears.
- Completing linked work in Taskies or Milestones updates the other, and linking or completing one subtask never completes unrelated work.
- A Habits completion updates Taskies and exposes the next occurrence. Calendar and streak history stay in Habits.
- Both integrations are optional. A person who uses only Taskies never needs to connect either app.
- New tasks take the person's [normal defaults](./defaults.md).
- By default the server may open an account's data for authorized work. The person can restrict this to their own devices ([encryption](./e2ee.md)).

## Platforms and Constraints

- Web, Linux and Android ship today. Windows and macOS builds are part of the stack decision ([ADR-005](./adr/005-cross-platform-stack.md)) and follow [platform scope](../.claude/skills/ship-change/PLATFORMS.md).
- Self-hosted, and fully usable offline.
- The apps talk only to servers the person connects, with no web fonts, CDNs, analytics or crash reporting ([privacy](./privacy.md)).
- Source-available for noncommercial use ([license](../LICENSE)).

## Not Doing

- iPhone and iPad apps.
- App store publication and app notarization.
- DecSync CC as a sync backend.

## Later

- Windows and macOS releases, when the owner turns them on.

## Assumptions

- Quick capture on a platform without direct system input may open a small focused composer, which the requirements say satisfies the intent.
- Quick add understands English only, as [task defaults](./defaults.md) describes. No source states which languages the product should support.

## Open Questions

- Which interface languages and accessibility level should Taskies meet?

## Words

| Term | Meaning |
| --- | --- |
| Account | A sync backend a person connects |
| Home account | The account that holds labels, saved filters and settings |
| Inbox | The list that stays on the device |
| Sealed record | A record encrypted before it leaves the device |
| Occurrence | One scheduled instance of a recurring task or habit |

## What to Validate

1. Capture a task from a shortcut, find it on another device, and confirm the normal defaults applied.
2. Link one Milestones subtask, complete it, and confirm unrelated work stays open.
3. Complete a linked habit in Taskies and see Habits record it and Taskies show the next occurrence.
4. Edit offline, reconnect, and see the change arrive on a second device with a visible sync state.
