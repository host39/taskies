# Installed Linux reminder

Install Taskies from the Linux package and use the same WebKitGTK automation tools as the
installed attachment check. This check also needs Dunst and its `dunstctl` command, the
D-Bus daemon and monitor, and an X11 display. Use Xvfb so a personal desktop session and its
notification daemon stay separate.

```sh
xvfb-run -a -s '-screen 0 1280x900x24' \
  python3 apps/dca/tests/installed/reminders.py /usr/bin/taskies
```

The script creates a private data profile and D-Bus session. It adds a task in the installed UI,
enables **When Due**, and sets the due date to a future whole minute. It checks that the real
Dunst daemon displays the task's notification and invokes Taskies' **Complete** action through
Dunst's documented action rule. It then verifies the task is checked and stays checked after
reopening the same profile. Allow about three minutes for the wall clock to reach the reminder
and for Taskies' 30-second poll.

This is foreground delivery on Linux with Dunst. Tray-hidden delivery and visible delivery on
macOS and Windows have separate platform prerequisites.
