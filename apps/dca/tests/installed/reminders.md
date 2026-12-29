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
the installed app’s tray menu before ending its WebDriver session. It matches the tray’s D-Bus
connection to the process that owns the visible Taskies window. This covers a normal exit.

The fourth check schedules the reminder in the foreground, quits from the tray, and restarts
the same profile with `taskies --hidden`, as on login. It checks that the main window stays hidden
when Dunst receives the notification. Selecting **Open** must make the window visible on X11
in the relaunched process group.

The abrupt exit check waits for a real **Snooze 15 min** action to commit in SQLite, kills the
Taskies process in the disposable WebDriver group, and reopens the same profile. It verifies
the exact deadline in the database and in **Next Reminder**. Completing the recurring task
then schedules its next occurrence without carrying over the old snooze.

The legacy profile check writes the browser's saved snooze format, quits through the tray,
and verifies that the installed app migrates the original deadline and occurrence into SQLite.

The Snooze Options check cancels the real Dunst action and confirms the same notice stays open.
It then chooses **1 Hour**, checks the exact SQLite deadline and selected occurrence, and verifies
that Taskies closes the notice only after saving. Restarting keeps the selected deadline and the
original task record.

Allow about three minutes per scheduled action for the wall clock and Taskies' 30-second poll.
Use `--action` with `complete`, `open`, `snooze`, `open-hidden`, `snooze-abrupt`,
`snooze-legacy` or `snooze-options` to run one check.
Visible delivery on macOS and Windows has separate platform prerequisites.

The protocol check uses a disposable Dunst session and works without an
installed Taskies package.

```bash
xvfb-run -a python3 apps/dca/tests/installed/reminders.py --protocol-only
```

This checks that two notices share the Taskies desktop entry, each retains its
own action and ID, and closing one notice leaves the other available.
