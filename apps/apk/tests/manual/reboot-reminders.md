# Installed Android Reboot Reminders

Use a disposable x86-64 Android 15 AVD with no Taskies installation and the matching APKs from a Native build. Keep its emulator port free.

```sh
bash apps/apk/tests/manual/reboot-reminders.sh taskies-reboot emulator-5554 app.apk app-test.apk
```

The launcher starts the AVD, grants notification access, and installs two near-future fixture reminders through the Android scheduler. It shuts the emulator down before the deadlines and waits until both deadlines have passed. The second boot uses the same emulator disk. The test waits for Android to post both notifications, checks the snooze is still an insistent alarm, and repeats the restore to check for duplicate notifications. It also verifies the same task rows and unread action queue across the reboot.
