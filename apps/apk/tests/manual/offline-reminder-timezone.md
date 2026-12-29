# Android Offline Reminder After a Time-Zone Change

This is the next installed acceptance case for Taskies #7. Build the production time-zone refresh and the `OfflineReminderTimezoneTest.localReminderRebasesWithoutReplacingSnooze` instrumentation case into matching APKs. Use a fresh Android 15 x86_64 `google_apis` AVD with both APKs installed. Leave Taskies unopened, and do not run the regular Android suite against this profile first. The runner discovers the test before any settings change, and the test checks that the fixture will not overwrite local data.

Grant the two reminder permissions on the disposable AVD without opening Taskies, then run the test through the launcher. Substitute the AVD's serial in all three commands.

```bash
adb -s emulator-5554 shell pm grant app.taskies android.permission.POST_NOTIFICATIONS
adb -s emulator-5554 shell cmd appops set app.taskies SCHEDULE_EXACT_ALARM allow
bash apps/apk/tests/manual/offline-reminder-timezone.sh emulator-5554
```

## Production Prerequisite

The system `TIMEZONE_CHANGED` broadcast must enqueue reminder reconciliation without a network constraint or a sync account. The production draft provides this path while retaining normal sync's account and network requirements.

The test observes the normal receiver and WorkManager path. The production draft reads the local workspace through `Headless` and `SyncPage`, computes floating reminders using the shared domain, and reconciles the native timers without draining queued actions. The test does not insert a sync account or run a server.

## Installed Test Contract

1. Use one fresh app profile and leave network disabled for the full check. The test owns its Android settings changes through `UiAutomation` shell commands. Turn off automatic time-zone selection, set the initial zone to `Etc/UTC` with `cmd alarm set-timezone`, and wait for Android and the scheduling WebView to observe it. Use airplane mode and disable Wi-Fi and mobile data. Check there is no active network with internet capability before the time-zone change and at the final assertions. No API server or login is needed. Grant notifications and exact-alarm access on the disposable emulator before arming reminders.
2. With no activity started, initialize the disposable app store through `SyncNative.open` and insert two local-only fixture tasks using the same serialized records as `Workspace`. The installed background page validates them and computes `atDue` reminders with the shared domain. Call the production schedule-only dispatcher for initial arming. Set an ordinary task eight hours ahead in UTC, so it remains future in both zones. Set a second task due soon and let Android post its notification. The test reads the app's own active notifications and invokes the posted Snooze action's `PendingIntent`.
3. Before the zone change, snapshot the ordinary task's scheduled instant and the snoozed task's retry. Read the pending Snooze action without draining it and check that the retry equals the action timestamp plus 15 minutes. The test separately checks the actual app-scoped RTC FIRE timer epochs from the Android 15 `dumpsys alarm` pending list.
4. With the app still closed, run `cmd alarm set-timezone Asia/Kolkata`. Poll with a bounded `SystemClock.elapsedRealtime()` deadline for the actual zone and the schedule result. The ordinary task's one active alarm must represent the same original local minute in `Asia/Kolkata`, now 5 h 30 min earlier in epoch time than it was in UTC. The entire app-scoped FIRE timer list must contain exactly that time and the original snooze deadline. The local-only task records and the one pending Snooze action must remain unchanged.
5. In `finally`, cancel fixture alarms and clear the fixture notifications. The runner restores the original time zone, automatic-zone setting, airplane mode, Wi-Fi and mobile data on success, assertion failure, or shell interrupt. Use one disposable AVD for this case and discard it after a runner force-kill or disconnection because an exit trap cannot then restore the device.

This scope checks time-zone rebasing and existing snooze preservation. A separate clock-change test should check elapsed snooze duration when the system clock jumps, and physical-device notification delivery remains separate.

## Foreground takeover

Use a separate fresh installation on the same kind of disposable emulator with the two permissions above. Run `bash apps/apk/tests/manual/offline-reminder-timezone.sh emulator-5554 foreground` or select `installed_reminder_foreground` in the native workflow. Discard the installation afterwards. The test leaves the foreground database open for the activity, so it does not delete the database files.

This case keeps the device offline and uses the installed notification's Snooze action. It opens a read-only background page and launches MainActivity before the first worker poll. It checks that the page closes, the foreground consumes Snooze, both previously unscheduled task reminders appear alongside the unchanged snooze deadline, and all three task records survive. The test controls the handoff directly. It does not exercise a WorkManager retry during an in-flight request.

## Periodic refresh offline

Use a separate fresh Android 15 installation with the same reminder permissions. Run `bash apps/apk/tests/manual/offline-reminder-timezone.sh emulator-5554 periodic`. The test registers Taskies' daily reminder work without an activity or an account and waits for its first automatic run with the emulator offline. It checks the saved reminder schedule against Android's pending timers. One task has a specific reminder date and time and no due date. The test waits for Android to post that task's real notification and checks that its timer is consumed while the other timers remain armed. It also checks that normal account sync still requires a connection and compares the stored task rows before refresh and after delivery.

This checks the recurring work configuration and the first scheduled run. An eight-day unattended emulator run is separate from this check.

## Quiet Hours

Use a fresh disposable Android 15 installation with both reminder permissions. Run
`bash apps/apk/tests/manual/offline-reminder-timezone.sh emulator-5554 quiet` or select
`installed_reminder_quiet_hours` in the native workflow. The test takes about a minute
on the device's real clock.

The fixture saves Quiet Hours and two reminders for one task in SQLite. The production
worker reads the workspace offline and asks Android to arm both timers for the end of Quiet
Hours. The test checks that both original deadlines pass without a notification, that only
the later reminder posts at the boundary, and that replaying a delivery leaves it unchanged.
The task row, including its notes and reminder settings, and the Quiet Hours row must
match their original contents.

## Interval reminders

Run the installed interval case with `native.yml` and `installed_reminder_interval=true`, or launch the `interval` mode on the disposable API 35 emulator. It verifies two notifications on the original cadence with Taskies closed and offline, one compact Android wake, an independent reminder timer, and unchanged SQLite task data.

## Snooze Options

On a fresh disposable API 35 emulator with the permissions above, run
`bash apps/apk/tests/manual/offline-reminder-timezone.sh emulator-5554 snooze`
or select `installed_reminder_snooze_options` in the native workflow.

The first run sends the installed notification’s **Snooze Options** action and taps
**Tomorrow** in the native dialog. It checks the configured 11:42 local deadline and
the recurring task’s original occurrence. The launcher force-stops Taskies. A new
process checks the saved snooze, refreshes the offline schedule and verifies both
Android timers and the original task rows. Use a fresh installation if either run stops early.
