#!/usr/bin/env python3
"""Preview a managed Taskies attachment from a fresh installed Linux profile."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
from urllib.parse import urlsplit

from attachments import ELEMENT, QUICK_ADD, installed_profile, wait_for


ACCOUNT = "Managed Attachment Fixture"
ACCOUNT_ROW = "button.pref-row"
SETTINGS = 'nav[aria-label="Settings"]'
SIDEBAR = 'nav[aria-label="Main"]'
ATTACHMENTS = 'section[aria-label="Attachments"]'


def choose_server(driver, url, account):
    driver.click(SIDEBAR + ' button[aria-label="More Options"]')
    driver.click_named('[role="menuitem"]', "Settings")
    driver.click(SETTINGS + ' a[href="/settings/accounts"]')
    driver.click_named(ACCOUNT_ROW, "Taskies Server")
    server_form = 'form:has(input[type="url"][id$="-url"])'
    driver.type(server_form + ' input[type="url"]', url)
    driver.type(server_form + ' input[id$="-name"]', account)
    driver.click_named(server_form + ' button[type="submit"]', "Next")


def connect(driver, url, username, password, setup_token=None, account=ACCOUNT):
    choose_server(driver, url, account)
    form = 'form:has(input[type="password"])'
    driver.type(form + ' input[autocomplete^="username"]', username)
    driver.type(form + ' input[type="password"]', password)
    if setup_token:
        # The first-run field ensures this mode only writes to an uninitialized fixture.
        driver.type(form + ' input[id$="-setup"]', setup_token)
    driver.click_named(form + ' button[type="submit"]', "Create Account" if setup_token else "Sign In")
    def connected():
        state = driver.run(
            "const form = document.querySelector(arguments[0]); "
            "const error = form?.querySelector('[role=alert]'); "
            "const row = [...document.querySelectorAll(arguments[1])].find(node => "
            "node.querySelector('.pref-label')?.textContent.trim() === arguments[2]); "
            "return error ? {error: error.textContent.trim()} : "
            "{summary: row?.querySelector('.pref-summary')?.textContent.trim()};",
            form, ACCOUNT_ROW, account,
        )
        if state.get("error"):
            raise RuntimeError(f"Connecting the disposable Taskies account failed: {state['error']}")
        return state.get("summary") == "Synced · Taskies"

    wait_for("the synced managed Taskies account", connected, timeout=60)


def add_project(driver, title, account=ACCOUNT):
    driver.click(SIDEBAR + ' button[aria-label="Add Project"]')
    name = 'input[aria-label="Project name"]'
    source = f'form:has({name}) select[aria-label="Account"]'
    wait_for("the Taskies account option", lambda: driver.run(
        "const select = document.querySelector(arguments[0]); "
        "const option = [...(select?.options ?? [])].find(item => item.text === arguments[1]); "
        "if (!option) return false; select.value = option.value; "
        "select.dispatchEvent(new Event('change', {bubbles:true})); return true;",
        source, account,
    ))
    driver.type(name, title + "\ue007")
    wait_for("the new synced project", lambda: driver.run(
        "return document.querySelector('main h1')?.textContent.trim() === arguments[0];", title,
    ))


def open_task(driver, project, title):
    button = wait_for("the task button on the selected project to be interactable", lambda: driver.run(
        """
        if (document.querySelector('main h1')?.textContent.trim() !== arguments[0]) return null;
        const button = [...document.querySelectorAll('main button[data-open-task]')].find(node =>
            node.querySelector(':scope > span > span:first-child')?.textContent.trim() === arguments[1]
        );
        if (!button || button.disabled || !button.getClientRects().length) return null;
        const {x, y, width, height} = button.getBoundingClientRect();
        const target = document.elementFromPoint(x + width / 2, y + height / 2);
        return button.contains(target) ? button : null;
        """, project, title,
    ))
    driver.click_element(button[ELEMENT])
    driver.element('button[aria-label="Close Task Details"]')


def assert_no_handoff(profile, receipt):
    paths = (profile / "cache").rglob("opened-attachments/*/*")
    if receipt.exists() or any(path.is_file() for path in paths):
        raise RuntimeError("An in-app preview dispatched or staged a file for another app")


def assert_preview_not_stored(profile, receipt, filename, text):
    assert_no_handoff(profile, receipt)
    path = profile / "data" / "app.taskies" / "taskies.sqlite3"
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as store:
        records = store.execute(
            "SELECT id, value FROM records WHERE kind = 'attachments'"
        ).fetchall()
        attachments = [(key, json.loads(value)) for key, value in records]
        matches = [(key, row) for key, row in attachments if row.get("name") == filename]
        if len(matches) != 1 or matches[0][1].get("mimeType") != "text/plain":
            raise RuntimeError("The fresh reader did not retain the synced attachment metadata")
        if store.execute("SELECT 1 FROM blobs WHERE id = ?", (matches[0][0],)).fetchone():
            raise RuntimeError("The in-app preview cached the attachment bytes in SQLite")
        if store.execute("SELECT 1 FROM records WHERE instr(value, ?) > 0", (text,)).fetchone():
            raise RuntimeError("The in-app preview stored its plaintext in a record")


def published_blob(store, original):
    # Local API storage atomically publishes files under their account directory.
    files = [
        path for path in store.glob("*/*")
        if not path.name.startswith(".") and path.is_file()
    ]
    if not files:
        return False
    if len(files) != 1:
        raise RuntimeError("The disposable API should contain exactly one published attachment")
    payload = files[0].read_bytes()
    if len(payload) <= len(original) or original in payload:
        raise RuntimeError("The API did not store a sealed attachment payload")
    return True


def exercise(binary, url, setup_token, store):
    username = f"preview{secrets.token_hex(6)}"
    password = secrets.token_urlsafe(24)
    project = "Encrypted Attachment Project"
    task = "Preview a remote encrypted attachment"
    filename = "managed-preview.txt"
    text = f"Encrypted remote text fixture {secrets.token_hex(16)}"
    original = text.encode("utf-8")
    preview_button = f'button[aria-label="Preview {filename}"]'

    with installed_profile(binary) as (driver, profile, receipt):
        connect(driver, url, username, password, setup_token)
        add_project(driver, project)
        driver.click("main button.add-row")
        driver.type(QUICK_ADD + ' input[aria-label="Task name"]', task)
        driver.click(QUICK_ADD + ' button[type="submit"]')
        wait_for("the saved Quick Add dialog to close", lambda: not driver.locate(QUICK_ADD))
        open_task(driver, project, task)
        fixture = profile / filename
        fixture.write_bytes(original)
        driver.type(ATTACHMENTS + ' input[type="file"]', str(fixture))
        driver.element(preview_button)
        driver.click('button[aria-label="Close Task Details"]')
        driver.click(SIDEBAR + ' button[aria-label="More Options"]')
        driver.click_named('[role="menuitem"]', "Sync Now")
        wait_for("the API to publish the sealed attachment", lambda: published_blob(store, original), timeout=60)
        assert_no_handoff(profile, receipt)
    print("The API received the sealed attachment and the uploader profile closed.", flush=True)

    with installed_profile(binary) as (driver, profile, receipt):
        connect(driver, url, username, password)
        driver.click_named(SIDEBAR + ' a[href^="/projects/"] span.truncate', project)
        open_task(driver, project, task)
        driver.element(preview_button)
        assert_preview_not_stored(profile, receipt, filename, text)
        driver.click(preview_button)
        dialog = f'dialog[open][aria-label="Preview {filename}"]'
        reader = dialog + ' textarea[aria-label="Attachment Text"]'
        wait_for("the exact decrypted read-only text", lambda: driver.run(
            "const field = document.querySelector(arguments[0]); "
            "return field?.readOnly === true && field.value === arguments[1];",
            reader, text,
        ), timeout=45)
        assert_preview_not_stored(profile, receipt, filename, text)
        driver.click(dialog + ' button[aria-label="Close Preview"]')
        wait_for("the encrypted attachment preview to close", lambda: not driver.locate(dialog))
        driver.element(preview_button)
        assert_preview_not_stored(profile, receipt, filename, text)
    print("A separate profile decrypted and previewed the API attachment without a handoff.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="Installed Taskies binary or shipped AppImage")
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        parser.error("provide an executable installed Taskies binary or AppImage")
    if not os.environ.get("DISPLAY"):
        parser.error("run with a Linux display, for example xvfb-run")
    for command in ("WebKitWebDriver", "dbus-run-session", "xdg-mime"):
        if not shutil.which(command):
            parser.error(f"{command} is required")
    url = os.environ.get("TASKIES_TEST_URL", "").rstrip("/")
    parsed = urlsplit(url)
    if (
        parsed.scheme != "http" or parsed.hostname != "127.0.0.1"
        or parsed.username is not None or parsed.password is not None
        or parsed.path or parsed.query or parsed.fragment
    ):
        parser.error("TASKIES_TEST_URL must be the origin of a disposable loopback Taskies API")
    setup_token = os.environ.get("TASKIES_TEST_SETUP_TOKEN")
    if not setup_token:
        parser.error("TASKIES_TEST_SETUP_TOKEN must bootstrap the disposable API")
    store = Path(os.environ["ATTACHMENTS_DIR"]) if os.environ.get("ATTACHMENTS_DIR") else None
    if store is None or not store.is_dir() or any(store.iterdir()):
        parser.error("ATTACHMENTS_DIR must be the API's empty disposable attachment directory")
    exercise(binary, url, setup_token, store)


if __name__ == "__main__":
    main()
