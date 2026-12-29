#!/usr/bin/env python3
"""Exercise the installed Linux reminder actions through Dunst."""

import argparse
from contextlib import contextmanager
import os
from pathlib import Path
import re
import select
import shutil
import subprocess
import tempfile
import uuid

from attachments import ELEMENT, QUICK_ADD, detach_document_portal, launch, wait_for

ACTION_KEYS = {"complete": "complete", "open": "default", "snooze": "snooze", "open-hidden": "default"}


@contextmanager
def process(command, environment, output, *, new_session=False):
    with subprocess.Popen(command, env=environment, stdout=output, stderr=subprocess.DEVNULL,
                          start_new_session=new_session) as child:
        try:
            yield child
        finally:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()


@contextmanager
def notification_session(profile, action):
    environment = {
        **os.environ,
        "TAURI_WEBVIEW_AUTOMATION": "true",
        "APPIMAGE_EXTRACT_AND_RUN": "1",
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


def tray_quit(environment):
    """Resolve the installed app's Quit item on this fixture's private session bus."""
    menu = "/org/ayatana/NotificationItem/tray_icon_tray_app_main/Menu"

    def call(owner, path, method, *args, check=True):
        return subprocess.run(
            ["gdbus", "call", "--session", "--timeout", "2", "--dest", owner,
             "--object-path", path, "--method", method, *args],
            env=environment, text=True, capture_output=True, timeout=5, check=check,
        ).stdout.strip()

    def bus(method, *args):
        return call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus." + method, *args)

    def find():
        for owner in re.findall(r"'(:\d+\.\d+)'", bus("ListNames")):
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


def add_reminder(driver, title):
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
    driver.click('button[aria-label="Close Task Details"]')
    print(f"Scheduled a normal Taskies reminder for {date} {time} UTC.", flush=True)


def snoozed_until(driver):
    return driver.run(
        "const rows = JSON.parse(localStorage.getItem('taskies.reminders.snoozes') ?? '[]'); "
        "return rows.length === 1 ? Date.parse(rows[0].until) : null;"
    )


def window_visible(client=None):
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
        if client is not None:
            # The AppImage launcher can spawn a child in the same process group.
            owner = subprocess.check_output(
                ["xprop", "-id", match[1], "_NET_WM_PID"], text=True, timeout=5,
            )
            if os.getpgid(int(owner.split()[-1])) != client.pid:
                raise RuntimeError("The visible Taskies window belongs to a different process")
        return True
    return False


def invoke(action, environment, journal, title, client=None):
    def delivered():
        if client is not None and client.poll() is not None:
            raise RuntimeError("Taskies exited before showing the reminder")
        visible = subprocess.check_output(
            ["dunstctl", "count", "displayed"], env=environment, text=True, timeout=5,
        ).strip()
        return visible == "1" and f'string "{title}"' in journal.read_text()

    wait_for("the scheduled task notification to appear in Dunst", delivered, timeout=190)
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


def exercise(binary, profile, action):
    title = f"Linux reminder {uuid.uuid4().hex[:8]}"
    checkbox = f'input[aria-label="Complete {title}"]'

    def checked(driver):
        return driver.run("return document.querySelector(arguments[0])?.checked === true;", checkbox)

    deadline = None
    with notification_session(profile, action) as (environment, journal):
        with launch(binary, environment, private_bus=False) as driver:
            input_value(driver, 'main select[aria-label="Show"]', "all")
            quit_app = tray_quit(environment)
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
                deadline = wait_for("the notification action to save a snooze", lambda: snoozed_until(driver))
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
                    wait_for("the same snooze to remain after reopening", lambda: snoozed_until(driver) == deadline)
                    driver.element(checkbox)
                    assert not checked(driver), "Reopening after a snooze completed the task."
    print(f"Dunst displayed the packaged app's reminder and verified {action}.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="Installed Taskies binary or shipped AppImage")
    parser.add_argument("--action", choices=ACTION_KEYS, help="Run one action instead of all four")
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        parser.error("provide an executable installed Taskies binary or AppImage")
    if not os.environ.get("DISPLAY"):
        parser.error("use a Linux X11 display, for example xvfb-run")
    for command in ("WebKitWebDriver", "dbus-daemon", "dbus-monitor", "gdbus", "dunst", "dunstctl"):
        if not shutil.which(command):
            parser.error(f"{command} is required")
    if args.action in (None, "open-hidden") and not (shutil.which("xwininfo") and shutil.which("xprop")):
        parser.error("xwininfo and xprop are required to verify the hidden window")
    for action in (args.action,) if args.action else ACTION_KEYS:
        with tempfile.TemporaryDirectory(prefix="taskies-reminder-") as directory:
            exercise(binary, Path(directory), action)


if __name__ == "__main__":
    main()
