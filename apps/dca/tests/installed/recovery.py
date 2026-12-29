#!/usr/bin/env python3
"""Recover a managed account by emailed code in the installed Linux app."""

from dataclasses import dataclass
from http.client import HTTPConnection
import json
from pathlib import Path
import secrets
import subprocess
import sys
from urllib.parse import quote

from attachments import QUICK_ADD, installed_profile, wait_for
from encrypted_attachment import ACCOUNT_ROW, SIDEBAR, add_project, choose_server, connect, open_task


ACCOUNT = "Recovery Fixture"
PROJECT = "Garden"
TASK = "Prune roses"
NOTES = 'textarea[aria-label="Description"]'
CODE = 'input[autocomplete="one-time-code"]:enabled'


@dataclass(frozen=True)
class Mailbox:
    origin: str
    port: int
    address: str

    def get(self, path):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request("GET", "/api/v1/" + path)
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError("Mailbox unavailable")
            return json.load(response)
        finally:
            connection.close()

    def code(self, *, recovery):
        # Match the recipient and purpose as in the web recovery suite. Never open a link.
        def delivered():
            for message in self.get("messages")["messages"]:
                if message["To"][0]["Address"] != self.address:
                    continue
                lines = self.get("message/" + quote(message["ID"], safe=""))["Text"].splitlines()
                reset = any(line.startswith(self.origin + "/auth/recover?") for line in lines)
                if reset == recovery and len(lines) > 2 and lines[2]:
                    return lines[2]
            return None

        return wait_for("the matching email", delivered)


def verify_email(driver, mail, password):
    driver.click_named(ACCOUNT_ROW, ACCOUNT)
    driver.click_named(ACCOUNT_ROW, "Add Email Address")
    dialog = 'dialog[open][aria-label="Add Email Address"]'
    driver.type(dialog + ' input[type="email"]', mail.address)
    driver.click_named(dialog + " button", "Send Verification Code")
    proof = 'dialog[open] input[autocomplete="current-password"]'
    wait_for("password confirmation or email verification", lambda:
             driver.locate(proof) or driver.locate(dialog + " " + CODE))
    if driver.locate(proof):
        driver.type(proof, password)
        driver.click_named('dialog[open]:has(input[type="password"]) button', "Continue")
    driver.type(dialog + " " + CODE, mail.code(recovery=False))
    driver.click_named(dialog + " button", "Verify Email Address")
    wait_for("the verified address in Settings", lambda: driver.run(
        "return [...document.querySelectorAll('button.pref-row .pref-summary')].some("
        "row => row.textContent.trim() === arguments[0]);", mail.address,
    ))


def publish(driver, database, notes):
    add_project(driver, PROJECT, ACCOUNT)
    project = driver.run("return location.pathname;")
    driver.click("main button.add-row")
    driver.type(QUICK_ADD + ' input[aria-label="Task name"]', TASK)
    driver.type(QUICK_ADD + " " + NOTES, notes)
    driver.click(QUICK_ADD + ' button[type="submit"]')
    wait_for("Quick Add to close", lambda: not driver.locate(QUICK_ADD))
    driver.click(SIDEBAR + ' button[aria-label="More Options"]')
    driver.click_named('[role="menuitem"]', "Sync Now")

    def uploaded():
        result = subprocess.check_output([
            "docker", "exec", database, "psql", "-XAt", "-U", "postgres", "-d", "postgres",
            "-c", "SELECT EXISTS (SELECT 1 FROM records WHERE kind = 'tasks' AND data IS NOT NULL)",
        ], text=True, timeout=10)
        return result.strip() == "t"

    wait_for("the task to reach disposable PostgreSQL", uploaded, timeout=60)
    return project


def recover(driver, mail, username, password, replacement):
    choose_server(driver, mail.origin, ACCOUNT)
    driver.click_named("main button", "Forgot password?")
    driver.type('form[aria-label="Recover Your Password"] input[type="email"]', mail.address)
    driver.click_named("main button", "Send Recovery Email")
    wait_for("the selected server beside the code", lambda: driver.run(
        "const input = document.querySelector(arguments[0]); "
        "return input?.labels[0]?.textContent.trim() === 'Recovery Code' && "
        "input.form.innerText.includes(arguments[1]);", CODE, mail.origin,
    ))
    driver.type("form " + CODE, mail.code(recovery=True))
    driver.click_named("main button", "Continue")
    form = 'form[aria-label="Choose a New Password"]'
    driver.type(form + ' input[id$="-password"]', replacement)
    driver.type(form + ' input[id$="-confirm"]', replacement)
    driver.click(form + ' button[type="submit"]')
    wait_for("the managed vault result", lambda: driver.run(
        "return [...document.querySelectorAll('main [role=status]')].some(node => "
        "node.innerText.includes('Password changed. Sign in with it.') && "
        "node.innerText.includes('Your encrypted data stays in place.'));"
    ), timeout=60)
    driver.click_named('main [role="status"] button', "Sign In")
    wait_for("the recovered username", lambda: driver.run(
        "return document.querySelector('input[autocomplete^=username]')?.value === arguments[0];",
        username,
    ))
    driver.type('input[autocomplete="current-password"]', password)
    driver.click_named('form button[type="submit"]', "Sign In")
    wait_for("rejection of the previous password", lambda: driver.run(
        "return document.querySelector('form [role=alert]')?.innerText.includes('Wrong username or password.');"
    ))


def exercise(binary, database, setup, origin, port):
    username = "recover" + secrets.token_hex(6)
    mail = Mailbox(origin, port, username + "@example.test")
    password = secrets.token_urlsafe(24)
    replacement = secrets.token_urlsafe(24)
    notes = "Before the first frost " + secrets.token_hex(8)
    with installed_profile(binary, observe=False) as (driver, _, _):
        connect(driver, origin, username, password, setup.read_text().strip(), ACCOUNT)
        verify_email(driver, mail, password)
        project = publish(driver, database, notes)
    print("Verified the address and uploaded the original task.", flush=True)

    with installed_profile(binary, observe=False) as (driver, _, _):
        recover(driver, mail, username, password, replacement)
    print("Recovered by email code and rejected the previous password.", flush=True)

    with installed_profile(binary, observe=False) as (driver, _, _):
        connect(driver, origin, username, replacement, account=ACCOUNT)
        driver.click_named(SIDEBAR + ' a[href^="/projects/"] span.truncate', PROJECT)
        open_task(driver, PROJECT, TASK)
        wait_for("the original project and task description", lambda: driver.run(
            "return location.pathname === arguments[0] && "
            "document.querySelector(arguments[1])?.value === arguments[2];", project, NOTES, notes,
        ))
    print("A fresh profile signed in and read the synced project, task and original notes.")


if __name__ == "__main__":
    try:
        exercise(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]),
                 f"http://127.0.0.1:{int(sys.argv[4])}", int(sys.argv[5]))
    except Exception as error:
        # Keep WebDriver errors, mailbox responses and server messages out of CI logs.
        if isinstance(error, RuntimeError) and str(error).startswith("Timed out waiting for "):
            raise SystemExit(str(error)) from None
        raise SystemExit(f"Installed recovery failed ({type(error).__name__})") from None
