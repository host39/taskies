# Installed Linux reminder

Install Taskies from the Linux package and use the same WebKitGTK automation tools as the
installed attachment check. This check also needs Dunst and its `dunstctl` command, the
D-Bus daemon and monitor, `gdbus` (`libglib2.0-bin`) and an X11 display with `xwininfo`
and `xprop` (`x11-utils`). Use Xvfb to isolate the test from the desktop session.

```sh
xvfb-run -a -s '-screen 0 1280x900x24' \
  python3 apps/dca/tests/installed/reminders.py /usr/bin/taskies
```

The script creates a private data profile and D-Bus session for each action. It adds a task in
the installed UI, enables **When Due**, and sets the due date to a future whole minute. Dunst
displays the notification and uses its action rule to invoke **Complete**, **Open**, or
**Snooze 15 min**. The checks verify that the right task opens, completion and snooze survive
reopening, and opening or snoozing leaves the task incomplete. The check uses **Quit** in
the installed app’s tray menu before ending its WebDriver session. This lets WebKit finish
saving local storage before the same profile reopens.

The fourth check schedules the reminder in the foreground, quits from the tray, and restarts
the same profile with `taskies --hidden`, as on login. It checks that the main window stays hidden
when Dunst receives the notification. Selecting **Open** must make the window visible on X11
in the relaunched process group.

Allow about three minutes per action for the wall clock and Taskies' 30-second poll. Use
`--action complete`, `--action open`, `--action snooze` or `--action open-hidden` to run a single check.
Visible delivery on macOS and Windows has separate platform prerequisites.
