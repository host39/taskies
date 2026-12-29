#!/usr/bin/env python3
"""Exercise the installed Linux reminder actions through Dunst."""

import argparse
from contextlib import closing, contextmanager, suppress
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import sqlite3
import subprocess
import tempfile
import uuid

from attachments import ELEMENT, QUICK_ADD, detach_document_portal, launch, wait_for

ACTION_KEYS = {
    "complete": "complete", "open": "default", "snooze": "snooze", "open-hidden": "default",
    "snooze-abrupt": "snooze", "snooze-legacy": "snooze", "snooze-options": "snooze-options",
}


@contextmanager
def process(command, environment, output, *, new_session=False):
    with subprocess.Popen(command, env=environment, stdout=output, stderr=subprocess.DEVNULL,
                          start_new_session=new_session) as child:
        try:
            yield child
        finally:
            def stop(sig):
                if child.poll() is not None:
                    return
                with suppress(ProcessLookupError):
                    if new_session:
                        os.killpg(child.pid, sig)
                    else:
                        child.send_signal(sig)

            stop(signal.SIGTERM)
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                stop(signal.SIGKILL)


@contextmanager
def notification_session(profile, action, *, additional_rules=""):
    environment = {
        **os.environ,
        "TAURI_WEBVIEW_AUTOMATION": "true",
        "APPIMAGE_EXTRACT_AND_RUN": "1",
        # WebKit's GPU subprocess does not need a shader cache in the disposable profile.
        "MESA_SHADER_CACHE_DISABLE": "true",
        "TZ": "UTC",
    }
    for name in ("cache", "config", "data", "state", "runtime"):
        directory = profile / name
        directory.mkdir(mode=0o700)
        variable = "XDG_RUNTIME_DIR" if name == "runtime" else f"XDG_{name.upper()}_HOME"
        environment[variable] = str(directory)
    config = profile / "dunstrc"
    config.write_text(
        f"[taskies-test]\nappname = Taskies\naction_name = {ACTION_KEYS[action]}\ntimeout = 0\n"
        + additional_rules
    )
    journal = profile / "notifications.log"
    filters = [
        "type='method_call',interface='org.freedesktop.Notifications',member='Notify'",
        "type='signal',interface='org.freedesktop.Notifications',member='ActionInvoked'",
    ]
    try:
        with process(["dbus-daemon", "--session", "--nofork", "--print-address=1"],
                     environment, subprocess.PIPE) as bus:
            if not select.select([bus.stdout], [], [], 8)[0]:
                raise RuntimeError("The disposable session bus did not start")
            address = bus.stdout.readline().decode().strip()
            if not address:
                raise RuntimeError("The disposable session bus returned no address")
            environment["DBUS_SESSION_BUS_ADDRESS"] = address
            with process(["dunst", "-conf", str(config)], environment, subprocess.DEVNULL) as daemon:
                def ready():
                    if daemon.poll() is not None:
                        raise RuntimeError("Dunst exited before it owned the notification service")
                    return subprocess.run(
                        ["dunstctl", "count", "displayed"], env=environment, capture_output=True, timeout=5,
                    ).returncode == 0

                wait_for("the Dunst notification service", ready)
                with journal.open("w") as output:
                    with process(["dbus-monitor", "--session", *filters], environment, output):
                        yield environment, journal
    finally:
        detach_document_portal(profile / "runtime")


def desktop_notice(journal, title):
    identity = rf'string "Taskies"\s+uint32 0\s+string "taskies"\s+string "{re.escape(title)}"'
    for packet in re.split(r"^(?=method call|signal)", journal.read_text(), flags=re.MULTILINE):
        if (
            "member=Notify" in packet and re.search(identity, packet)
            and re.search(r'string "desktop-entry"\s+variant\s+string "Taskies"', packet)
        ):
            return packet


def exercise_protocol(profile):
    """Two notifications with one app identity retain their own IDs and action keys."""
    rules = (
        "\n[global]\nicon_position = off\n"
        "\n[taskies-snooze]\nsummary = Protocol Snooze\naction_name = snooze\n"
    )
    with notification_session(profile, "complete", additional_rules=rules) as (environment, journal):
        def call(method, *args):
            return subprocess.check_output(
                ["gdbus", "call", "--session", "--timeout", "10",
                 "--dest", "org.freedesktop.Notifications",
                 "--object-path", "/org/freedesktop/Notifications", "--method",
                 f"org.freedesktop.Notifications.{method}", *args],
                env=environment, text=True, timeout=12,
            )

        def displayed(count):
            return subprocess.check_output(
                ["dunstctl", "count", "displayed"], env=environment, text=True, timeout=10,
            ).strip() == str(count)

        def invoked():
            return dict(re.findall(
                r'member=ActionInvoked[^\n]*\n\s*uint32 (\d+)\n\s*string "([^"]+)"',
                journal.read_text(),
            ))

        wait_for("the D-Bus monitor to start", lambda: journal.stat().st_size, timeout=10)
        expected = {}
        for title, action in [("Protocol Complete", "complete"), ("Protocol Snooze", "snooze")]:
            reply = call(
                "Notify", "Taskies", "0", "taskies", title, "Disposable reminder",
                "['complete', 'Complete', 'snooze', 'Snooze 15 min']",
                "{'desktop-entry': <'Taskies'>}", "0",
            )
            notification_id = re.fullmatch(r"\(uint32 (\d+),\)", reply.strip())
            assert notification_id, "Dunst did not return a notification ID."
            expected[notification_id[1]] = action
            wait_for("the Taskies desktop identity in the notification payload",
                     lambda: desktop_notice(journal, title), timeout=10)
            wait_for("the notification to appear", lambda: displayed(len(expected)), timeout=10)

        assert len(expected) == 2, "Two notices used the same notification ID."
        actions = {}

        def next_action():
            return next(((key, value) for key, value in invoked().items() if key not in actions), None)

        for remaining in (1, 0):
            subprocess.run(["dunstctl", "action", "0"], env=environment, check=True, timeout=10)
            selected_id, selected_action = wait_for("the selected notification action", next_action, timeout=10)
            actions[selected_id] = selected_action
            # Close by ID to exercise the protocol regardless of the daemon's auto-dismiss policy.
            call("CloseNotification", selected_id)
            wait_for("only the chosen notification to close", lambda: displayed(remaining), timeout=10)

        assert actions == expected, "The notification actions did not retain their separate IDs."
    print("Dunst received the Taskies desktop identity and kept both notification actions independent.",
          flush=True)


def tray_quit(environment, process_group):
    """Resolve Quit on the process that owns the installed app's visible window."""
    menu = "/org/ayatana/NotificationItem/tray_icon_tray_app_main/Menu"
    pid = wait_for("the foreground Taskies window on X11", visible_taskies_pid)
    if os.getpgid(pid) != process_group:
        raise RuntimeError("The visible Taskies window belongs to a different process")

    def call(owner, path, method, *args, check=True):
        try:
            return subprocess.run(
                ["gdbus", "call", "--session", "--timeout", "2", "--dest", owner,
                 "--object-path", path, "--method", method, *args],
                env=environment, text=True, capture_output=True, timeout=5, check=check,
            ).stdout.strip()
        except subprocess.TimeoutExpired:
            if check:
                raise
            return ""

    def bus(method, *args, check=True):
        return call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus." + method,
                    *args, check=check)

    def find():
        for owner in re.findall(r"'(:\d+\.\d+)'", bus("ListNames")):
            # Unrelated clients may run no event loop and never reply to a menu query.
            if bus("GetConnectionUnixProcessID", owner, check=False) != f"(uint32 {pid},)":
                continue
            layout = call(owner, menu, "com.canonical.dbusmenu.GetLayout", "0", "1", "['label']", check=False)
            item = re.search(r"\((\d+), \{'label': <'Quit'>\}", layout)
            if item and "<'Show Taskies'>" in layout:
                return owner, item[1]

    owner, item = wait_for("the Taskies tray menu", find)

    def quit_app():
        # Closing the window hides Taskies. Killing the driver's process group can interrupt
        # WebKit's localStorage transaction, so quit the app before WebDriver cleans up.
        call(owner, menu, "com.canonical.dbusmenu.Event", item, "clicked", "<0>", "0")
        wait_for("Taskies to quit", lambda: bus("NameHasOwner", owner) == "(false,)")

    return quit_app


def input_value(driver, selector, value):
    driver.element(selector)
    driver.run(
        "const input = document.querySelector(arguments[0]); "
        "const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set; "
        "setter.call(input, arguments[1]); input.dispatchEvent(new Event('change', {bubbles:true}));",
        selector, value,
    )


def add_reminder(driver, title, *, recurring=False):
    driver.click("main button.add-row")
    driver.type(QUICK_ADD + ' input[aria-label="Task name"]', title)
    driver.click(QUICK_ADD + ' button[type="submit"]')
    wait_for("the saved task", lambda: not driver.locate(QUICK_ADD))
    driver.click("main button[data-open-task]")
    reminder = wait_for("the task's Reminders control", lambda: driver.run(
        "return [...document.querySelectorAll('button.sheet-row')].find(row => "
        "row.querySelector('.sheet-label')?.textContent === 'Reminders') ?? null;",
    ))
    driver.request("POST", driver.session + f"/element/{reminder[ELEMENT]}/click", {})
    dialog = 'dialog[open][aria-label="Reminders"]'
    switch = wait_for("the When Due switch", lambda: driver.run(
        "const dialog = document.querySelector(arguments[0]); "
        "return [...(dialog?.querySelectorAll('label') ?? [])].find(label => "
        "label.textContent.trim() === 'When due')?.querySelector('input[role=switch]') ?? null;",
        dialog,
    ))
    driver.request("POST", driver.session + f"/element/{switch[ELEMENT]}/click", {})
    driver.element(dialog + ' input[role="switch"][aria-checked="true"]')
    driver.click(dialog + " button.primary-button")

    driver.click('button[aria-label^="Due Date:"]')
    dates = 'dialog[open][aria-label="Due Date"]'
    # Use the app's actual wall clock and allow time for the UI to save the minute-aligned due date.
    date, time = driver.run(
        "const at = new Date(Math.ceil((Date.now() + 75000) / 60000) * 60000); "
        "const pad = value => String(value).padStart(2, '0'); "
        "return [at.getFullYear() + '-' + pad(at.getMonth() + 1) + '-' + pad(at.getDate()), "
        "pad(at.getHours()) + ':' + pad(at.getMinutes())];",
    )
    input_value(driver, dates + ' input[type="date"]', date)
    time_input = dates + ' input[type="time"]'
    wait_for("the due time control to be enabled", lambda: driver.locate(time_input + ":enabled"))
    input_value(driver, time_input, time)
    driver.click(dates + ' button[type="submit"]')
    wait_for("the due date to save", lambda: not driver.locate(dates))
    if recurring:
        driver.click('button[aria-label^="Repeat:"]')
        driver.click_named('[role="menuitemradio"]', "Every day")
        driver.element('button[aria-label="Repeat: Every day"]')
    driver.click('button[aria-label="Close Task Details"]')
    print(f"Scheduled a Taskies reminder for {date} {time} UTC.", flush=True)


def snoozed_until(driver, profile):
    saved = desktop_snoozes(profile)
    if saved and len(saved) == 1:
        return driver.run("return Date.parse(arguments[0]);", saved[0]["until"])
    return driver.run(
        "const rows = JSON.parse(localStorage.getItem('taskies.reminders.snoozes') ?? '[]'); "
        "return rows.length === 1 ? Date.parse(rows[0].until) : null;"
    )


def mapped_window():
    # A hidden GTK application can still have a tiny utility window with the same title.
    # Check the main window's configured minimum size and actual map state on this private X11 display.
    def info(*args):
        return subprocess.check_output(
            ["xwininfo", *args], env={**os.environ, "LC_ALL": "C"}, text=True, timeout=5,
        )

    for line in info("-root", "-tree").splitlines():
        match = re.match(r'\s*(0x[0-9a-f]+) "Taskies": .*? (\d+)x(\d+)[+-]', line)
        if not match or int(match[2]) < 360 or int(match[3]) < 480:
            continue
        state = info("-id", match[1], "-stats")
        if "Map State:" not in state:
            raise RuntimeError("X11 did not report the Taskies window state")
        if "Map State: IsViewable" not in state:
            continue
        return match[1]
    return None


def window_pid(window):
    owner = subprocess.check_output(["xprop", "-id", window, "_NET_WM_PID"], text=True, timeout=5)
    match = re.search(r"= (\d+)\s*$", owner)
    return int(match[1]) if match else None


def visible_taskies_pid():
    window = mapped_window()
    return window_pid(window) if window else None


def window_visible(client=None):
    window = mapped_window()
    if window and client is not None:
        # The AppImage launcher can spawn a child in the same process group.
        pid = window_pid(window)
        if pid is None or os.getpgid(pid) != client.pid:
            raise RuntimeError("The visible Taskies window belongs to a different process")
    return bool(window)


def invoke(action, environment, journal, title, client=None):
    def delivered():
        if client is not None and client.poll() is not None:
            raise RuntimeError("Taskies exited before showing the reminder")
        visible = subprocess.check_output(
            ["dunstctl", "count", "displayed"], env=environment, text=True, timeout=5,
        ).strip()
        return visible == "1" and f'string "{title}"' in journal.read_text()

    wait_for("the scheduled task notification to appear in Dunst", delivered, timeout=190)
    wait_for("the installed app to identify the notification as Taskies",
             lambda: desktop_notice(journal, title), timeout=5)
    if client is not None:
        if window_visible():
            raise RuntimeError("The Taskies window was visible before Open")
        print("Dunst received the reminder while Taskies was hidden.", flush=True)
    subprocess.run(["dunstctl", "action", "0"], env=environment, check=True, timeout=5)
    wait_for(f"Dunst to invoke {action}", lambda: re.search(
        rf'member=ActionInvoked[^\n]*\n\s*uint32\s+\d+\n\s*string "{ACTION_KEYS[action]}"',
        journal.read_text(),
    ))


def open_hidden(binary, environment, journal, title):
    wait_for("the original Taskies window to close", lambda: not window_visible())
    environment = environment.copy()
    environment.pop("TAURI_WEBVIEW_AUTOMATION")
    with process([str(binary), "--hidden"], environment, subprocess.DEVNULL, new_session=True) as client:
        invoke("open-hidden", environment, journal, title, client)

        def shown():
            if client.poll() is not None:
                raise RuntimeError("Taskies exited instead of showing the hidden window")
            return window_visible(client)

        wait_for("Open to show the hidden Taskies window", shown)
        tray_quit(environment, client.pid)()
        client.wait(timeout=5)


def exercise(binary, profile, action):
    title = f"Linux reminder {uuid.uuid4().hex[:8]}"
    checkbox = f'input[aria-label="Complete {title}"]'

    def checked(driver):
        return driver.run("return document.querySelector(arguments[0])?.checked === true;", checkbox)

    deadline = None
    with notification_session(profile, action) as (environment, journal):
        with launch(binary, environment, private_bus=False) as driver:
            input_value(driver, 'main select[aria-label="Show"]', "all")
            quit_app = tray_quit(environment, driver.process_group)
            add_reminder(driver, title)
            driver.element(checkbox)
            if checked(driver):
                raise RuntimeError("The task was already complete before its reminder rang")

            if action == "open-hidden":
                wait_for("the foreground Taskies window on X11", window_visible)
            else:
                invoke(action, environment, journal, title)
            if action == "complete":
                wait_for("the notification action to complete the task", lambda: checked(driver))
            elif action == "open":
                wait_for("the reminder to open the corresponding task", lambda: driver.run(
                    "return document.querySelector('.task-panel textarea[aria-label=\"Task name\"]')"
                    "?.value === arguments[0];", title,
                ))
                driver.element(checkbox)
                assert not checked(driver), "Opening a reminder completed the task."
            elif action == "snooze":
                deadline = wait_for("the notification action to save a snooze", lambda: snoozed_until(driver, profile))
                remaining = deadline - driver.run("return Date.now();")
                assert 14 * 60_000 < remaining <= 15 * 60_000, "The snooze did not defer by 15 minutes."
                assert not checked(driver), "Snoozing a reminder completed the task."
            quit_app()
        if action == "open-hidden":
            open_hidden(binary, environment, journal, title)
        elif action != "open":
            with launch(binary, environment, private_bus=False) as driver:
                input_value(driver, 'main select[aria-label="Show"]', "all")
                if action == "complete":
                    wait_for("completion to remain after reopening", lambda: checked(driver))
                else:
                    wait_for("the same snooze to remain after reopening", lambda: snoozed_until(driver, profile) == deadline)
                    driver.element(checkbox)
                    assert not checked(driver), "Reopening after a snooze completed the task."
    print(f"Dunst displayed the packaged app's reminder and verified {action}.", flush=True)


def read_sqlite_record(profile, query, args):
    database = profile / "data" / "app.taskies" / "taskies.sqlite3"
    if not database.is_file():
        return None
    try:
        # The application owns the only writer. Seeing the row from a new reader proves commit.
        with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            row = db.execute(query, args).fetchone()
    except sqlite3.OperationalError as error:
        if error.sqlite_errorcode in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            return None
        raise
    return json.loads(row[0]) if row else None


def stored_record(profile, kind, key):
    return read_sqlite_record(profile, "SELECT value FROM records WHERE kind = ? AND id = ?", (kind, key))


def task_with_title(profile, title):
    return read_sqlite_record(
        profile, "SELECT value FROM records WHERE kind = 'tasks' AND json_extract(value, '$.title') = ?", (title,),
    )


def desktop_snoozes(profile):
    row = stored_record(profile, "meta", "device-reminder-snoozes")
    return row["desktopSnoozes"] if row is not None else None


def next_reminder(driver, target):
    driver.click('nav[aria-label="Main"] button[aria-label="More Options"]')
    driver.click_named('[role="menuitem"]', "Settings")
    driver.click('nav[aria-label="Settings"] a[href="/settings/general"]')
    wait_for(f"Next Reminder to show the expected time ({target})", lambda: driver.run(
        "const row = [...document.querySelectorAll('.pref-row')].find(item => "
        "item.querySelector('.pref-label')?.textContent === 'Next Reminder'); "
        "return row?.querySelector('.pref-summary')?.textContent === "
        "new Date(arguments[0]).toLocaleString(undefined, {weekday:'short', month:'short', day:'numeric', "
        "hour:'numeric', minute:'2-digit'});", target,
    ))


def stop_abruptly(driver):
    window = wait_for("the visible Taskies window", mapped_window)
    pid = window_pid(window)
    descriptor = os.pidfd_open(pid)
    try:
        if pid is None or os.getpgid(pid) != driver.process_group:
            raise RuntimeError("Refusing to stop a process outside the disposable WebDriver group")
        signal.pidfd_send_signal(descriptor, signal.SIGKILL)
        driver.session = ""
        if not select.select([descriptor], [], [], 10)[0]:
            raise RuntimeError("The disposable Taskies process did not exit after SIGKILL")
    finally:
        os.close(descriptor)


def exercise_abrupt(binary, profile):
    title = f"Water fixture {uuid.uuid4().hex[:8]}"
    checkbox = f'input[aria-label="Complete {title}"]'
    with notification_session(profile, "snooze-abrupt") as (environment, journal):
        with launch(binary, environment, private_bus=False) as driver:
            input_value(driver, 'main select[aria-label="Show"]', "all")
            add_reminder(driver, title, recurring=True)
            original = wait_for("the recurring task record", lambda: task_with_title(profile, title))
            task_id = original["id"]
            assert original["due"] and original["recurrence"]["rule"] == "FREQ=DAILY"
            invoke("snooze-abrupt", environment, journal, title)
            saved = wait_for("the acknowledged snooze in SQLite", lambda: desktop_snoozes(profile))
            assert len(saved) == 1 and saved[0]["taskId"] == task_id
            assert saved[0]["occurrence"] == original["due"], "Snooze lost the recurrence occurrence."
            remaining = driver.run("return Date.parse(arguments[0]) - Date.now();", saved[0]["until"])
            assert 14 * 60_000 < remaining <= 15 * 60_000, "The snooze deadline was not fifteen minutes away."
            stop_abruptly(driver)
        with launch(binary, environment, private_bus=False) as driver:
            input_value(driver, 'main select[aria-label="Show"]', "all")
            assert desktop_snoozes(profile) == saved, "The acknowledged snooze changed after abrupt exit."
            next_reminder(driver, saved[0]["until"])
            driver.click('nav[aria-label="Main"] a[href="/inbox"]')
            driver.click(checkbox)
            expected_date = (datetime.fromisoformat(original["due"]["date"]) + timedelta(days=1)).date().isoformat()
            expected = {**original["due"], "date": expected_date}
            wait_for("the same task to advance to the next occurrence", lambda: (
                (current := stored_record(profile, "tasks", task_id))
                and current["due"] == expected and current["completedAt"] is None
            ))
            next_reminder(driver, expected_date + "T" + expected["time"])
            wait_for("the old occurrence's snooze to be removed", lambda: desktop_snoozes(profile) == [], timeout=65)
    print("The same acknowledged SQLite snooze survived SIGKILL and did not defer the next occurrence.", flush=True)


def exercise_snooze_options(binary, profile):
    title = f"Snooze choice fixture {uuid.uuid4().hex[:8]}"
    dialog = 'dialog[open][aria-label="Snooze Options"]'
    with notification_session(profile, "snooze-options") as (environment, journal):
        def displayed():
            return subprocess.check_output(
                ["dunstctl", "count", "displayed"], env=environment, text=True, timeout=5,
            ).strip()

        with launch(binary, environment, private_bus=False) as driver:
            input_value(driver, 'main select[aria-label="Show"]', "all")
            add_reminder(driver, title, recurring=True)
            task = wait_for("the original task record", lambda: task_with_title(profile, title))
            invoke("snooze-options", environment, journal, title)
            driver.click_named(dialog + " button", "Cancel")
            wait_for("the chooser to close", lambda: not driver.locate(dialog))
            assert displayed() == "1", "Cancel removed the original notification."
            assert not desktop_snoozes(profile), "Cancel saved a snooze."

            invoke("snooze-options", environment, journal, title)
            before = driver.run("return Date.now();")
            driver.click_named(dialog + " button", "1 Hour")
            saved = wait_for("the one-hour snooze in SQLite", lambda: desktop_snoozes(profile))
            after = driver.run("return Date.now();")
            assert len(saved) == 1 and saved[0]["taskId"] == task["id"]
            assert saved[0]["occurrence"] == task["due"], "Snooze lost the recurrence occurrence."
            assert before + 3_600_000 <= saved[0]["deadline"] <= after + 3_600_000
            wait_for("the acknowledged notification to close", lambda: displayed() == "0")
            stop_abruptly(driver)

        with launch(binary, environment, private_bus=False) as driver:
            assert desktop_snoozes(profile) == saved, "The selected deadline changed across restart."
            assert stored_record(profile, "tasks", task["id"]) == task, "Snoozing changed the task."
            next_reminder(driver, saved[0]["until"])
    print("Snooze Options kept the notice on Cancel and saved the exact one-hour deadline across restart.", flush=True)


def exercise_legacy(binary, profile):
    title = f"Legacy fixture {uuid.uuid4().hex[:8]}"
    with notification_session(profile, "snooze-legacy") as (environment, _):
        with launch(binary, environment, private_bus=False) as driver:
            input_value(driver, 'main select[aria-label="Show"]', "all")
            add_reminder(driver, title, recurring=True)
            task = wait_for("the legacy task record", lambda: task_with_title(profile, title))
            until = driver.run("return new Date(Date.now() + 15 * 60_000).toISOString().slice(0, 19);")
            row = {"taskId": task["id"], "until": until, "occurrence": task["due"]}
            driver.run("localStorage.setItem('taskies.reminders.snoozes', JSON.stringify([arguments[0]]));", row)
            assert desktop_snoozes(profile) is None, "The legacy profile already had a migrated row."
            tray_quit(environment, driver.process_group)()
        with launch(binary, environment, private_bus=False) as driver:
            saved = wait_for("the migrated snooze in SQLite", lambda: desktop_snoozes(profile))
            assert saved == [row], "Migration changed the existing deadline or occurrence."
            next_reminder(driver, until)
    print("An existing WebKit snooze migrated to SQLite with its original deadline and occurrence.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, nargs="?", help="Installed Taskies binary or shipped AppImage")
    cases = parser.add_mutually_exclusive_group()
    cases.add_argument("--action", choices=ACTION_KEYS, help="Run one action instead of the full reminder suite")
    cases.add_argument("--protocol-only", action="store_true", help="Verify notification identity and actions with Dunst")
    args = parser.parse_args()
    if not os.environ.get("DISPLAY"):
        parser.error("use a Linux X11 display, for example xvfb-run")
    commands = ["dbus-daemon", "dbus-monitor", "gdbus", "dunst", "dunstctl"]
    if not args.protocol_only:
        commands += ["WebKitWebDriver", "xwininfo", "xprop"]
    for command in commands:
        if not shutil.which(command):
            parser.error(f"{command} is required")
    if args.protocol_only:
        with tempfile.TemporaryDirectory(prefix="taskies-notification-protocol-") as directory:
            exercise_protocol(Path(directory))
        return
    if args.binary is None or not args.binary.is_file() or not os.access(args.binary, os.X_OK):
        parser.error("provide an executable installed Taskies binary or AppImage")
    binary = args.binary.resolve()
    for action in (args.action,) if args.action else ACTION_KEYS:
        with tempfile.TemporaryDirectory(prefix="taskies-reminder-") as directory:
            profile = Path(directory)
            if action == "snooze-abrupt":
                exercise_abrupt(binary, profile)
            elif action == "snooze-legacy":
                exercise_legacy(binary, profile)
            elif action == "snooze-options":
                exercise_snooze_options(binary, profile)
            else:
                exercise(binary, profile, action)


if __name__ == "__main__":
    main()
