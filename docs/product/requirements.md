# Taskies: Product Requirements

The product idea is in [IDEA.md](../IDEA.md). The [coverage map](#coverage-map) at the end maps each requirement to existing behavior, an issue, or a deferral.

## The Product

Taskies is the place to capture and complete everyday work, whether it is a reminder, a recurring chore, or a next step in a longer project. It should have the depth that makes [Tasks.org](http://Tasks.org) useful and the quiet, dependable sync that makes Todoist feel like the same list on every device. People should be able to self-host and use a supported backend such as CalDAV instead of being locked into a single service.

## Daily Use

- Create a task, put it in the right list or project, add an attachment, set a reminder, or make it recurring. These should feel like ordinary task operations, not add-ons. The user should not have to understand how the backend stores them to use them.
- A change made on one screen should show up on the others in the background. Opening the app should not be the normal way to force sync. When sync cannot complete, the user should be able to tell the difference between work they have captured and work that has reached their other devices.
- Capturing a thought should not require navigating the full app. On Android, provide an entry point from the home screen or Quick Settings; on desktop, provide a shortcut that puts the user straight into a focused input. Typing a name and submitting should create a real task using the user's normal defaults and let them return to what they were doing. If an OS cannot place an input directly in the system surface, opening a small focused composer satisfies the intent.

### Additional Project Details

- Much is already built. Check the current implementation and GitHub issues before opening missing work; the recording intentionally does not replace those specs.
- Preserve recurring tasks, attachments, reminders, and strong to-do organization. Support multiple backends including CalDAV and background sync; confirm the additional sync option against the existing issue (transcribed as “A2E sync”). Enable end-to-end encryption where applicable through RS Auth.
- Android: add a home-screen widget and/or a Quick Settings tile near Wi-Fi and mobile data. Prefer direct text entry where the OS permits it; otherwise tap to open a small focused input with the keyboard up. Enter creates a task with all normal defaults and dismisses the input without opening the full app.
- Desktop: a keyboard shortcut opens a centered Spotlight-like popup with immediate focus. Submit with Enter, use task defaults, and dismiss. Apply the quick-capture principle on other screens where feasible. Track this as a feature ticket if it is not already tracked.

## Working with the Other Apps

- With Milestones, a user can pull in a whole project or choose only the task or subtask they actually want to see. A single linked item belongs in the Taskies project the user selects. Completing linked work in either app updates the other. Time tracking remains available for linked work. For recurring work, completion should advance the schedule rather than make the activity disappear forever.
- With Habits, a scheduled habit can appear as something due in Taskies. A completion in Habits updates Taskies and exposes the next occurrence; the calendar and streak history remain in Habits. A person who uses only Taskies should never need to connect either app.

### Additional Project Details

- Surface a complete linked Milestones project or a selected task/subtask under a chosen Taskies project. Track time on linked work and synchronize completion both ways. For recurring items, sync completions and the rolled-over next date. Example: Exercise appears under Periodic Tasks and completing a gym visit updates Milestones.
- Surface scheduled Habits as recurring to-dos. Marking a habit complete in Habits updates Taskies and rolls it to the next scheduled occurrence. Do not require either integration to use Taskies.

## What to Validate

Capture a task from a shortcut, find it on another device, and verify that the normal defaults applied. Link just one Milestones subtask and check that completing it does not complete unrelated work. Check which existing sync backends, task behaviors and end-to-end encryption work are already supported before breaking out remaining work.

## Coverage Map

"Shipped" means the behavior is implemented in Taskies. Peer-specific and installed-device verification is recorded separately from implementation status.

| Requirement | Status | Where |
| --- | --- | --- |
| Projects, sections, subtasks, labels, filters and views | Shipped | #1, #3, #12, #16; `packages/domain`, [filters.md](../filters.md) |
| Recurring tasks that move to the next date on completion | Shipped | #6; [recurrence.md](../recurrence.md), CLAUDE.md non-negotiables |
| Attachments as an ordinary task operation | Shipped | `attachments` sync kind and `/api/v1/attachments`; [sync.md](../sync.md#attachments) |
| Reminders on phone and desktop | Shipped on Android and Linux | [Reminders](../reminders.md); deferred [Windows](https://github.com/host39/taskies/issues/490) and [macOS](https://github.com/host39/taskies/issues/491) checks |
| Normal task defaults | Shipped | #8; [defaults.md](../defaults.md) |
| Time tracking | Shipped | #17 |
| Self-hosting without a single required backend; works fully offline | Shipped | #5, #10; README "Get Started" |
| CalDAV backend | Shipped | `packages/caldav`; [collection listing follow-up](https://github.com/host39/taskies/issues/503) |
| EteSync backend ("A2E sync" is EteSync) | Shipped | `packages/etesync` |
| DAVx⁵ | Verified on Android with OpenTasks and jtx Board | [Sync](../sync.md#davx-on-android) and [installed acceptance](https://github.com/host39/taskies/issues/4) |
| WebDAV folder backend | Supported | Sync Taskies records and attachments through a dedicated WebDAV folder. [Sync](../sync.md#webdav) |
| Backend adapter contract | Shipped | `apps/web/src/sync/types.ts` and [sync guide](../sync.md) |
| Sync in the background, without opening the app | Shipped on Android ([sync.md](../sync.md#android-background-sync)) and in the desktop tray; a browser syncs while a tab is open | |
| Tell captured work apart from work that reached other devices | Per-account status and a local outbox | [Sync](../sync.md) describes the account-level indicators |
| End-to-end encryption through RSAuth | Shipped | #47, #127; [e2ee.md](../e2ee.md) |
| Android quick capture (widget or Quick Settings tile, focused composer, dismiss after Enter) | Shipped: the quick add widget and a Quick Settings tile open a focused field over the current screen ([capture.md](../capture.md), [widgets.md](../widgets.md#quick-capture)) | #130 |
| Desktop quick capture (global shortcut, Spotlight-style popup) | Shipped: Ctrl+Shift+Space opens a centered capture window ([capture.md](../capture.md)) | #131 |
| Quick capture on other screens where feasible | Shipped where feasible: the desktop tray's Add task and `taskies --capture` (Wayland); the browser keeps quick add ([capture.md](../capture.md#other-surfaces)) | #131 |
| Milestones link for projects, tasks and subtasks | Selected project and task pairing, eligible two-way completion, time sync and recurring completion summaries | [Milestones setup and limits](../integrations.md#connect-milestones) and [linked-write follow-up](https://github.com/host39/taskies/issues/398) |
| Habits as scheduled tasks, with history in Habits | Implemented for peers that offer the compatible Taskies link API | [Habits setup](../integrations.md#connect-habits) and [encrypted Habits follow-up](https://github.com/host39/habits/issues/99) |
| Taskies works with neither integration connected | Shipped | [Both links are optional](../integrations.md#connection-and-consent) |
| Validate on real devices and servers | Verification depends on the platform and peer | [Paired API tests](../integrations.md#paired-api-test) and [platform risks](../ARCHITECTURE.md#risks) |
