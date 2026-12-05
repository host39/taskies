# Reminders

Issue #7. Tasks ring from the reminder list on each task (Tasks.org's reminders), set in the task's detail panel. New tasks get the defaults from Settings (at start, when due, when overdue, as in Tasks.org).

## When a Task Rings

The rules live in the domain (`packages/domain/src/reminders`), and the apps only ask "what rang since my last check?" (`dueAlarms`).

| Reminder | Rings |
| --- | --- |
| At start | At the start date's time, or at the reminder time for an all-day start |
| When due | At the due time, or at the reminder time for an all-day task |
| Before due | That many minutes before the due time (up to 30 days) |
| When overdue | At the reminder time on each day after the due date, until the task is completed or moved |

- The reminder time is a setting (Settings, Reminders), 09:00 unless changed. It is synced with the other settings.
- Completed tasks never ring. A recurring task rings for its current date. Completing it from a notification moves it to its next date, the Tasks.org way.
- Times are floating wall-clock times like due dates: a task due at 09:00 rings at 09:00 wherever the device is.
- When the app was closed through several alarms, the task rings once, for the latest, when the app next checks. A first start rings nothing from before it.

## Ring Modes

| Mode | Desktop app | Browser |
| --- | --- | --- |
| Once | One notification | One notification |
| Five times | Rings every minute, five times, unless handled; stays on screen | The same, while the tab is open |
| Nonstop | Rings every minute until handled; stays on screen | The same, while the tab is open |

Any action on a notification (Open, Complete, Snooze, or closing it) stops the repeats.

## Snooze

Snooze waits 15 minutes. While a snooze is ahead, the task's other alarms are quiet, and when it ends the task rings once. Snoozes and the time of the last check stay on the device (`localStorage`): a snooze on the laptop does not quiet the phone, and every device with Taskies open rings, as two Tasks.org installs would.

## Where Notifications Appear

| Where | How |
| --- | --- |
| Browser | The Notification API while a Taskies tab is open. Allow notifications in Settings. Clicking a notification opens the task; browsers show no buttons without a service worker |
| Linux desktop app | Notifications from the app (`apps/native/src-tauri/src/notify.rs`), also while the window is hidden in the tray, with Open, Complete, and Snooze 15 min |
| macOS and Windows apps | The title and text, without buttons |
| Android and iOS | Scheduled with the system ahead of time: the coming week, at most 50, refreshed when tasks change or the app comes to the front. Android uses exact alarms on a Reminders channel. Complete and Snooze buttons; every ring mode rings once |

The desktop app can start on login (Settings, Reminders). It then starts in the tray, so reminders ring without opening a window. The tray also shows a running timer next to the icon, with Stop timer in its menu.

## Limits

- The apps check every 30 seconds, so a reminder may ring up to half a minute late. A device that sleeps rings what it missed when it wakes.
- The browser rings only while a Taskies tab is open.
- CalDAV sync does not map reminders yet: alarms (`VALARM`) set in other apps stay on the server untouched but do not ring in Taskies, and reminders set in Taskies stay in Taskies.
