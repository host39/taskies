#!/usr/bin/env python3
"""Exercise the installed Linux app's two-server OIDC flow on a disposable runner."""

from dataclasses import dataclass
from pathlib import Path
import os
import subprocess
import sys

from attachments import installed_profile, wait_for
from encrypted_attachment import ACCOUNT_ROW, SETTINGS, SIDEBAR, add_project


@dataclass(frozen=True)
class Account:
    name: str
    api: str
    provider: str


AUTHELIA = "AUTHELIA_TEST_DIR" in os.environ
PROVIDER = "Authelia" if AUTHELIA else "Dex"
FIRST = Account("one", "http://127.0.0.1:16580", "127.0.0.1:16581")
SECOND = Account("two", "http://127.0.0.1:16582", "127.0.0.1:16583")
ACCOUNTS = SETTINGS + ' a[href="/settings/accounts"]'


def browser(profile, environment):
    scheme = "https" if AUTHELIA else "http"
    handler = "taskies-oidc-browser.desktop"
    desktop = profile / "data" / "applications" / handler
    desktop.parent.mkdir()
    script = Path(__file__).with_name("oidc_browser.py").resolve()
    desktop.write_text(
        "[Desktop Entry]\nType=Application\nName=Taskies Chrome fixture\n"
        f'Exec=python3 "{script}" "{profile}" %u\nMimeType=x-scheme-handler/{scheme};\nNoDisplay=true\n'
    )
    subprocess.run(["xdg-mime", "default", handler, f"x-scheme-handler/{scheme}"], env=environment, check=True)


def settings(driver):
    driver.click(SIDEBAR + ' button[aria-label="More Options"]')
    driver.click_named('[role="menuitem"]', "Settings")
    driver.click(ACCOUNTS)


def sign_in(driver, profile, account):
    label = f"Sign in with {PROVIDER} {account.name}"
    wait_for("the provider address beside its sign-in button", lambda: driver.run(
        "const button = [...document.querySelectorAll('main button')].find(item => "
        "item.textContent.trim() === arguments[0]); "
        "return button?.nextElementSibling?.innerText.trim() === arguments[1];",
        label, account.provider,
    ))
    receipt = profile / "browser.log"
    driver.click_named("main button", label)
    try:
        wait_for("the selected provider and client in Chrome's launch request", lambda:
                 receipt.exists() and receipt.read_text().strip() == f"{account.provider} taskies-{account.name}",
                 timeout=60)
        wait_for("the selected account to sync after the callback", lambda: driver.run(
            "const row = [...document.querySelectorAll(arguments[0])].find(node => "
            "node.querySelector('.pref-label')?.textContent.trim() === arguments[1]); "
            "return row?.querySelector('.pref-summary')?.textContent.trim() === 'Synced · Taskies';",
            ACCOUNT_ROW, account.name,
        ), timeout=60)
    finally:
        receipt.unlink(missing_ok=True)
        wait_for("the private browser to exit", lambda: not any(profile.glob("browser-*")), timeout=15)


def details(driver, account):
    driver.click_named(ACCOUNT_ROW, account.name)
    identity = f"Fixture {account.name}" if AUTHELIA else "Kilgore Trout"
    wait_for("Provider identity and administrator settings at the selected API", lambda: driver.run(
        "const main = document.querySelector('main')?.innerText; "
        "return main?.includes(arguments[0]) && main.includes(arguments[1]) && "
        "main.includes('Manage Server Accounts');", account.api, identity,
    ))


def connect(driver, profile, work, account):
    driver.click_named(ACCOUNT_ROW, "Taskies Server")
    form = 'form:has(input[type="url"][id$="-url"])'
    driver.type(form + ' input[type="url"]', account.api)
    driver.type(form + ' input[id$="-name"]', account.name)
    driver.click_named(form + ' button[type="submit"]', "Next")
    driver.type('main input[id$="-setup"]', (work / account.name / "setup").read_text().strip())
    sign_in(driver, profile, account)
    details(driver, account)
    print(f"Connected the installed app to {account.name} through Chrome.", flush=True)


def projects(database, account):
    rows = subprocess.check_output([
        "docker", "exec", database, "psql", "-XAt", "-U", "postgres", "-d", f"taskies_{account.name}",
        "-c", "SELECT id FROM records WHERE kind = 'projects' AND data IS NOT NULL",
    ], text=True, timeout=10)
    return set(rows.splitlines())


def publish(driver, database, account):
    add_project(driver, f"Project {account.name}", account.name)
    project = driver.run("return decodeURIComponent(location.pathname.slice('/projects/'.length))")
    driver.click(SIDEBAR + ' button[aria-label="More Options"]')
    driver.click_named('[role="menuitem"]', "Sync Now")
    wait_for(f"project in database {account.name}", lambda: project in projects(database, account), timeout=60)
    return project


def exercise(binary, database, work):
    if AUTHELIA:
        os.environ["OIDC_FIXTURE"] = str(work)
    with installed_profile(binary, observe=False, prepare=browser) as (driver, profile, _):
        settings(driver)
        connect(driver, profile, work, FIRST)
        driver.click(ACCOUNTS)
        driver.click_named(ACCOUNT_ROW, "Add Account")
        connect(driver, profile, work, SECOND)

        driver.click(ACCOUNTS)
        details(driver, FIRST)
        driver.click_named(ACCOUNT_ROW, "Sign Out")
        driver.click_named(ACCOUNT_ROW, "Sign In")
        sign_in(driver, profile, FIRST)
        details(driver, FIRST)
        first = publish(driver, database, FIRST)
        settings(driver)
        details(driver, SECOND)
        second = publish(driver, database, SECOND)
        if first in projects(database, SECOND) or second in projects(database, FIRST):
            raise RuntimeError("A project reached the wrong Taskies server")
        print("Signed back into the first account. Both accounts synced to their own servers.")


if __name__ == "__main__":
    exercise(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))
