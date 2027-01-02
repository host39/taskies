# Reminders

Issue #7. Tasks ring from the reminder list on each task, set in the task's detail panel. New tasks get the reminders set as defaults in Settings; out of the box there are none.

## When a Task Rings

The rules live in the domain (`packages/domain/src/reminders`), and the apps only ask "what rang since my last check?" (`dueAlarms`).

| Reminder | Rings |
| --- | --- |
| At start | At the start date's time, or at the reminder time for an all-day start |
| When due | At the due time, or at the reminder time for an all-day task |
| Date and time | At the exact local date and time you choose, even if the task has no start or due date |
| Repeating interval | At your chosen local starting time, then every set number of minutes, hours, or days until the task is complete |
| Before due | That many minutes before the due time (up to 30 days) |
| When overdue | At the reminder time on each day after the due date, until the task is completed or moved |

- The reminder time is a setting (Settings, Reminders), 09:00 unless changed. It is synced with the other settings.
- Completed tasks never ring. A recurring task rings for its current date. Completing it from a notification moves it to its next date.
- Times are floating wall-clock times like due dates: a task due at 09:00 rings at 09:00 wherever the device is.
- You can add several date-and-time reminders to a task. Editing the start or due date leaves them in place. Completing a recurring task shifts them by the change from its old due date and time to the next occurrence.
- A repeating interval keeps its original cadence after a snooze. A missed window produces one notification for the latest tick. A new tick does not restart a five-times or continuous ring already in progress.

- When the app was closed through several alarms, the task rings once, for the latest, when the app next checks. A first start rings nothing from before it.

## Ring Modes

| Mode | Android | Desktop app | Browser |
| --- | --- | --- | --- |
| Once | One notification | One notification | One notification |
| Five times | Rings like an alarm for five minutes, then stays in the shade without sound | Rings every minute, five times, and beeps in between; stays on screen | The same, while the tab is open |
| Until dismissed | Rings like an alarm until handled | Rings every minute and beeps in between until handled; stays on screen | The same, while the tab is open |

Any action on a notification (Open, Complete, Snooze, Dismiss, or closing it) stops the ringing.

On Android, "Five times" and "Until dismissed" ring like an alarm clock, also with the app closed and the phone locked: a looping alarm sound and vibration on the Alarms channel (alarm volume; it rings in Do Not Disturb modes that let alarms through), and a full-screen alarm on the lock screen with Complete, Snooze 15 min, Open, and Dismiss. The app schedules them with the system's alarm clock, so they wake the phone from Doze to the minute. After a restart and device unlock, Android restores future alarms and can ring the latest missed alarm for each task whose reminder was scheduled before shutdown. Android 14 asks the person to allow full-screen alarms, and Android 12 and later to allow exact alarms: Settings, Reminders shows a button for each while it is off. A button pressed while the app is closed waits on the phone (`alarm-actions.json`) until the app runs again, which then completes or snoozes the task as of the moment it was pressed; Snooze also rings again in 15 minutes by itself.

The desktop app and the browser stop repeating an old alarm on their next check if an edit or sync moves the occurrence or removes the reminder.

The desktop app and the browser beep with Web Audio (no sound file), and on Linux the notification asks for the sound theme's alarm sound.

Complete applies to the occurrence shown in the notification. If that occurrence has already moved, the button leaves the next one unchanged.

## Quiet Hours

In **Settings → General → Reminders**, turn on **Quiet Hours** and choose a start and end. Times use the device’s time zone. If the end is earlier than the start, the window runs overnight. A reminder due during the window waits until it ends. If several reminders for the same task fall due while the device is quiet, Taskies delivers the latest one. A pending snooze takes precedence over that task’s other reminders and waits if its deadline falls in the window. An Android alarm that was already sounding keeps its notification controls.

## Daily Summary

Turn on **Daily Summary** in **Settings → General → Reminders** and choose a local time. If there are open tasks due today or overdue, Taskies lists them in one notification. Quiet Hours can defer the summary. Taskies builds it from the tasks available on the device, and a summary delivered on one device does not affect the others. Android uses its own **Daily Summary** notification channel. The browser needs an open tab.

## Snooze

**Snooze 15 min** is the quick action. On Android and Linux, **Snooze Options** also offers
**1 Hour**, **Tomorrow** at the all-day reminder time, and a custom date and time. The device saves
the resulting deadline locally. If the phone restarts after the retry is due, Android can ring the missed snooze when the device unlocks. While a snooze is ahead, the task's other alarms are quiet, and when it ends the task rings once. Snoozes and the time of the last check stay on the device. Desktop stores snoozes in its local database and retries a failed save with the original deadline. A snooze on the laptop does not quiet the phone.

## Where Notifications Appear

| Where | How |
| --- | --- |
| Browser | The browser schedules reminders and summaries while a Taskies tab is open and shows them through its service worker or the Notification API. Allow notifications in Settings. Clicking a reminder opens its task, and clicking a summary opens Taskies. Browser notifications have no task action buttons. Settings reports if the browser cannot deliver notifications. |
| Linux desktop app | Notifications from the app (`apps/dca/src/notify.rs`), also while the window is hidden in the tray, with Open, Complete, Snooze 15 min, and Snooze Options |
| macOS and Windows apps | The title and text, without buttons |
| Android | Scheduled with the system ahead of time (`Alarms.kt`): the coming week, refreshed when tasks change, the app comes to the front, or the clock or time zone changes. Exact alarms; Once on the Reminders channel, the other modes on the Alarms channel with the lock screen alarm. Complete and Snooze buttons |

Android groups ordinary reminder notices in the notification shade. Open or act on each task
from its own notice. Full-screen ringing alarms and the daily summary have separate notices.

Setting the first reminder asks for what reminders need, instead of waiting for Settings: the notification permission (browsers, Android 13 and later), and on Android, once notifications are on, the "Alarms and reminders" setting for exact alarms. While something is still missing, the reminder says so under its ring times with a button that fixes it: the dialog while it can still show, otherwise the system's notification settings for Taskies, "Alarms and reminders", or, for the ringing modes, lock screen alarms. Settings, Reminders shows the same rows.

The Android Delivery Status group shows the current notification, exact alarm, lock screen alarm and background access settings. When Android reports that Taskies has restricted background access, the group links to App Info. Open Battery there to allow background use. The setting name varies by phone.

On Android 8 and later, open **Settings → General → Sound and Vibration** to choose system sound
and vibration settings for reminder notifications, ringing alarms, and the daily summary. Android
stores these preferences on this device.

The desktop app can start on login (Settings, Reminders). It then starts in the tray, so reminders ring without opening a window. The tray also shows a running timer next to the icon, with Stop timer in its menu.

## Limits

- The desktop app and browser check every 30 seconds, so a reminder may ring up to half a minute late. Android recovery after shutdown covers reminders and snoozes already saved by the app. Android controls when boot recovery runs and whether notifications and alarm permissions allow delivery.
- The browser rings only while a Taskies tab is open.
- On Linux, Taskies identifies each reminder with its installed desktop entry. Desktop environments that group notices by application can group them while keeping the actions for each task. Dunst displays and controls the individual notices.
- [CalDAV](sync.md#mapping-choices) shares reminders at a timed start, at a timed due date or a whole number of minutes before it. Taskies writes these when you upload a new task or change that reminder. Editing the title alone leaves existing private reminders on this device. All-day, explicit date-and-time and interval reminders, overdue repeats and sound modes stay local to Taskies in CalDAV.
- Taskies can also ring supported relative display alarms from a calendar. An imported alarm stays separate from your own reminders. To remove an alarm set by another app, edit it in that app.
