#!/usr/bin/env python3
"""Exercise attachment preview and confirmed handoff in a packaged Linux Taskies app."""

import argparse
from contextlib import contextmanager, suppress
import errno
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener
import zlib


ELEMENT = "element-6066-11e4-a52e-4f735466cecf"
HANDLER = "taskies-attachment-fixture.desktop"
QUICK_ADD = 'dialog[open][aria-label="Quick Add"]'


def wait_for(description, check, timeout=30):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        result = check()
        if result:
            return result
        time.sleep(0.15)
    raise RuntimeError(f"Timed out waiting for {description}")


class WebDriver:
    def __init__(self, port):
        self.origin = f"http://127.0.0.1:{port}"
        self.client = build_opener(ProxyHandler({}))
        self.session = ""

    def request(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        request = Request(self.origin + path, data=data, method=method,
                          headers={"Content-Type": "application/json"})
        try:
            with self.client.open(request, timeout=45) as reply:
                return json.load(reply)["value"]
        except HTTPError as error:
            problem = json.load(error)["value"]
            code = problem.get("error")
            if code == "no such element":
                return None
            raise RuntimeError(f"WebDriver {method} {path}: {code}: {problem.get('message')}") from error

    def ready(self):
        try:
            return self.request("GET", "/status").get("ready")
        except URLError:
            return False

    def open(self, binary):
        result = self.request("POST", "/session", {"capabilities": {"alwaysMatch": {
            "webkitgtk:browserOptions": {"binary": str(binary)},
            "strictFileInteractability": False,
        }}})
        self.session = "/session/" + result["sessionId"]

    def run(self, script, *args):
        return self.request("POST", self.session + "/execute/sync", {"script": script, "args": args})

    def locate(self, selector):
        element = self.request("POST", self.session + "/element", {
            "using": "css selector", "value": selector,
        })
        return element and element[ELEMENT]

    def element(self, selector):
        return wait_for(selector, lambda: self.locate(selector))

    def click(self, selector):
        self.click_element(self.element(selector))

    def click_element(self, element):
        self.request("POST", self.session + f"/element/{element}/click", {})

    def click_named(self, selector, title):
        element = wait_for(title, lambda: self.run(
            "return [...document.querySelectorAll(arguments[0])].find(node => "
            "(node.querySelector('.pref-label') ?? node).textContent.trim() === arguments[1]) ?? null;",
            selector, title,
        ))
        self.click_element(element[ELEMENT])

    def type(self, selector, text):
        element = self.element(selector)
        self.request("POST", self.session + f"/element/{element}/value", {"text": text})


@contextmanager
def launch(binary, environment, *, private_bus=True):
    with socket.socket() as address:
        address.bind(("127.0.0.1", 0))
        port = address.getsockname()[1]
    driver = WebDriver(port)
    command = ["WebKitWebDriver", "--host=127.0.0.1", f"--port={port}"]
    if private_bus:
        keyring = Path(__file__).with_name("keyring.sh")
        command = ["dbus-run-session", "--", "bash", str(keyring), *command]
    with subprocess.Popen(command, env=environment, start_new_session=True) as process:
        driver.process_group = process.pid
        try:
            def ready():
                if process.poll() is not None:
                    raise RuntimeError("WebKitWebDriver exited during startup")
                return driver.ready()

            wait_for("WebKitWebDriver", ready)
            driver.open(binary)
            wait_for("the packaged app's Today page", lambda: driver.run(
                "return document.querySelector('main h1')?.textContent.trim() === 'Today'"
            ), timeout=60)
            driver.click('nav[aria-label="Main"] a[href="/inbox"]')
            wait_for("the packaged app's Inbox", lambda: driver.run(
                "return document.querySelector('main h1')?.textContent.trim() === 'Inbox'"
            ))
            print("Packaged Taskies launched on Today and opened Inbox in WebKitGTK.", flush=True)
            yield driver
        finally:
            if driver.session:
                with suppress(Exception):
                    driver.request("DELETE", driver.session)
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)


def png_bytes():
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\x00\x30\x90\xc0")) + chunk(b"IEND", b""))


def pdf_bytes():
    """Two pages with distinguishable painted pixels and no fonts or external resources."""
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 360] /Resources <<>> /Contents 5 0 R >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 360] /Resources <<>> /Contents 6 0 R >>",
    ]
    for paint in (b"1 0 0 rg", b"0 0 1 rg"):
        content = paint + b"\n0 0 240 360 re f\n"
        objects.append(f"<< /Length {len(content)} >>\nstream\n".encode() + content + b"endstream")

    document = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, obj in enumerate(objects, start=1):
        offsets.append(len(document))
        document.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(document)
    count = len(objects) + 1
    document.extend(f"xref\n0 {count}\n0000000000 65535 f \n".encode())
    for position in offsets:
        document.extend(f"{position:010} 00000 n \n".encode())
    document.extend(f"trailer\n<< /Size {count} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(document)


def painted_page_width(driver, current, page, color):
    selector = f'{current} figure[aria-label="Page {page}"] canvas'
    return driver.run(
        """
        const canvas = document.querySelector(arguments[0]);
        if (!canvas?.width || !canvas.height) return 0;
        const context = canvas.getContext('2d');
        const pixel = context.getImageData(Math.floor(canvas.width / 2),
                                           Math.floor(canvas.height / 2), 1, 1).data;
        // Zoom changes the displayed size without requiring a larger backing bitmap.
        return pixel.every((value, channel) => Math.abs(value - arguments[1][channel]) < 32)
            ? canvas.getBoundingClientRect().width : 0;
        """, selector, color,
    )


def mime_handler(profile, environment):
    applications = Path(environment["XDG_DATA_HOME"]) / "applications"
    applications.mkdir()
    receipt = profile / "handoff.jsonl"
    receiver = profile / "record-handoff.py"
    receiver.write_text(f'''import hashlib, json, stat, sys
from pathlib import Path
file = Path(sys.argv[1])
with Path({str(receipt)!r}).open("a") as output:
    print(json.dumps({{"path": str(file), "sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
                      "mode": stat.S_IMODE(file.stat().st_mode)}}), file=output)
''')
    (applications / HANDLER).write_text(
        f"[Desktop Entry]\nType=Application\nName=Taskies PNG fixture observer\n"
        f'Exec=python3 "{receiver}" %f\nMimeType=image/png;\nNoDisplay=true\n'
    )
    subprocess.run(["xdg-mime", "default", HANDLER, "image/png"], env=environment, check=True)
    selected = subprocess.check_output(["xdg-mime", "query", "default", "image/png"],
                                       env=environment, text=True).strip()
    if selected != HANDLER:
        raise RuntimeError("Could not register the disposable PNG MIME handler")
    return receipt


def exercise(driver, profile, receipt):
    text = profile / "fixture.txt"
    text.write_text("Taskies installed attachment smoke test\n")
    image = profile / "fixture.png"
    image.write_bytes(png_bytes())
    pdf = profile / "fixture.pdf"
    pdf.write_bytes(pdf_bytes())
    driver.click("main button.add-row")
    driver.type(QUICK_ADD + ' input[aria-label="Task name"]', "Attachment smoke")
    driver.click(QUICK_ADD + ' button[type="submit"]')
    wait_for("the saved task dialog to close", lambda: not driver.locate(QUICK_ADD))
    driver.click("main button[data-open-task]")
    file_input = 'section[aria-label="Attachments"] input[type="file"]'
    for fixture in (text, image, pdf):
        driver.type(file_input, str(fixture))
        driver.element(f'button[aria-label="Preview {fixture.name}"]')

    def preview(fixture):
        driver.click(f'button[aria-label="Preview {fixture.name}"]')
        return f'dialog[open][aria-label="Preview {fixture.name}"]'

    def dismiss(current):
        driver.click(current + ' button[aria-label="Close Preview"]')
        wait_for("the preview to close", lambda: not driver.locate(current))

    current = preview(text)
    wait_for("the real text preview", lambda: driver.run(
        "return document.querySelector(arguments[0])?.value === arguments[1]",
        current + ' textarea[aria-label="Attachment Text"]', text.read_text(),
    ))
    dismiss(current)

    current = preview(pdf)
    red, blue = [255, 0, 0, 255], [0, 0, 255, 255]
    wait_for("the first PDF page to paint red", lambda: painted_page_width(driver, current, 1, red))
    second_page = current + ' figure[aria-label="Page 2"]'
    driver.element(second_page)
    driver.run("document.querySelector(arguments[0]).scrollIntoView({block: 'center'});", second_page)
    width = wait_for("the second PDF page to paint blue",
                     lambda: painted_page_width(driver, current, 2, blue))
    driver.click(current + ' button[aria-label="Zoom In"]')
    wait_for("125% PDF zoom", lambda: driver.run(
        "return document.querySelector(arguments[0])?.textContent.includes('125%');", current,
    ))
    driver.run("document.querySelector(arguments[0]).scrollIntoView({block: 'center'});", second_page)
    wait_for("the painted second PDF page to appear larger at the higher zoom",
             lambda: painted_page_width(driver, current, 2, blue) > width)
    dismiss(current)
    print("Both PDF pages painted, the second page zoomed, and the preview closed.")

    def show_choice():
        current = preview(image)
        image_selector = current + ' img[alt="fixture.png"]'
        wait_for("the real PNG preview", lambda: driver.run(
            "return document.querySelector(arguments[0])?.naturalWidth === 1", image_selector,
        ))
        # Exercise the fallback with a valid PNG. Only the renderer event is injected.
        driver.run("document.querySelector(arguments[0]).dispatchEvent(new Event('error'))", image_selector)
        options = current + ' section[aria-label="Preview Unavailable"]'
        wait_for("the filename and type in the confirmation", lambda: driver.run(
            "const node = document.querySelector(arguments[0]); "
            "return node?.textContent.includes('fixture.png') && node.textContent.includes('image/png');", options,
        ))
        if receipt.exists():
            raise RuntimeError("Another app was invoked before the user chose Open")
        return current, options

    current, _ = show_choice()
    dismiss(current)
    if receipt.exists() or list((profile / "cache").rglob("opened-attachments/*/*")):
        raise RuntimeError("Dismissing the preview should not dispatch or stage the file")

    _, options = show_choice()
    wait_for("the Open in Another App action", lambda: driver.run(
        "return document.querySelector(arguments[0])?.textContent.trim() === 'Open in Another App'",
        options + " button.secondary-button",
    ))
    driver.click(options + " button.secondary-button")
    wait_for("the default MIME handler receipt", lambda: receipt.exists() and receipt.stat().st_size > 0)
    records = [json.loads(row) for row in receipt.read_text().splitlines()]
    if len(records) != 1:
        raise RuntimeError("Expected exactly one confirmed handoff")
    record = records[0]
    if (record["sha256"] != hashlib.sha256(image.read_bytes()).hexdigest() or record["mode"] != 0o600
            or not Path(record["path"]).is_relative_to(profile / "cache")
            or "opened-attachments" not in Path(record["path"]).parts):
        raise RuntimeError("The handler did not receive the original PNG in the private attachment cache")
    print("Text and PNG previewed. Dismissal opened nothing. Confirmed Open handed off the same PNG once.")


def detach_document_portal(runtime):
    # The private D-Bus session can exit before its FUSE mount is detached.
    documents = runtime / "doc"
    def mounted():
        try:
            return documents.stat().st_dev != runtime.stat().st_dev
        except FileNotFoundError:
            return False
        except OSError as failure:
            if failure.errno not in (errno.ECONNABORTED, errno.ENOTCONN):
                raise
            return True

    if not mounted():
        return
    unmount = shutil.which("fusermount3") or shutil.which("fusermount")
    if not unmount:
        raise RuntimeError("Cannot detach the disposable document portal without fusermount")
    result = subprocess.run([unmount, "-uz", str(documents)], check=False)
    if result.returncode and mounted():
        result.check_returncode()


@contextmanager
def installed_profile(binary, observe=True, *, prepare=None):
    with tempfile.TemporaryDirectory(prefix="taskies-installed-") as temporary:
        profile = Path(temporary)
        # Select the GLib MIME path even on a runner with Xvfb and no desktop shell.
        environment = {
            **os.environ,
            "TAURI_WEBVIEW_AUTOMATION": "true",
            "XDG_CURRENT_DESKTOP": "GNOME",
        }
        for name in ("cache", "config", "data", "state"):
            path = profile / name
            path.mkdir(mode=0o700)
            environment[f"XDG_{name.upper()}_HOME"] = str(path)
        runtime = profile / "runtime"
        runtime.mkdir(mode=0o700)
        environment["XDG_RUNTIME_DIR"] = str(runtime)
        environment["APPIMAGE_EXTRACT_AND_RUN"] = "1"
        if prepare:
            prepare(profile, environment)
        receipt = mime_handler(profile, environment) if observe else None
        try:
            with launch(binary, environment) as driver:
                yield driver, profile, receipt
        finally:
            detach_document_portal(runtime)


def connect_fixture(driver, url, account):
    driver.click('nav[aria-label="Main"] button[aria-label="More Options"]')
    driver.click_named('[role="menuitem"]', "Settings")
    driver.click('nav[aria-label="Settings"] a[href="/settings/accounts"]')
    driver.click_named('button.pref-row', "WebDAV")
    form = 'form:has(input[type="url"][id$="-url"])'
    driver.type(form + ' input[type="url"]', url)
    driver.type(form + ' input[id$="-name"]', account)
    driver.type(form + ' input[autocomplete="username"]', os.environ["WEBDAV_TEST_USER"])
    driver.type(form + ' input[autocomplete="current-password"]', os.environ["WEBDAV_TEST_PASSWORD"])
    driver.click_named(form + ' button[type="submit"]', "Connect")

    def connected():
        state = driver.run(
            "const form = document.querySelector(arguments[0]); "
            "return form?.querySelector('[role=alert]')?.textContent ?? "
            "[...document.querySelectorAll('button.pref-row')].some(row => "
            "row.querySelector('.pref-label')?.textContent === arguments[1]);", form, account,
        )
        if isinstance(state, str):
            raise RuntimeError(f"WebDAV connection failed: {state}")
        return state

    wait_for("the connected WebDAV fixture account", connected, timeout=50)


def exercise_remote(binary):
    url = os.environ["WEBDAV_TEST_URL"]
    if urlsplit(url).hostname != "127.0.0.1":
        raise RuntimeError("The hosted fixture must run on loopback")
    share = Path(os.environ["WEBDAV_TEST_ROOT"])
    account = "Attachment WebDAV Fixture"
    project = "Remote Attachment Check"
    filename = "fixture.desktop"
    task = "Attachment from WebDAV"
    contents = png_bytes()

    print("Opening a fresh uploader profile and connecting the fixture account.", flush=True)
    with installed_profile(binary) as (driver, profile, _receipt):
        connect_fixture(driver, url, account)
        driver.click('nav[aria-label="Main"] button[aria-label="Add Project"]')
        project_input = 'input[aria-label="Project name"]'
        account_input = 'form:has(' + project_input + ') select[aria-label="Account"]'
        wait_for("the WebDAV project account option", lambda: driver.run(
            "const select = document.querySelector(arguments[0]); "
            "const option = [...(select?.options ?? [])].find(item => item.text === arguments[1]); "
            "if (!option) return false; "
            "select.value = option.value; select.dispatchEvent(new Event('change', {bubbles: true})); "
            "return true;", account_input, account,
        ))
        driver.type(project_input, project + "\ue007")
        wait_for("the new WebDAV project page", lambda: driver.run(
            "return document.querySelector('main h1')?.textContent.trim() === arguments[0];", project,
        ))
        driver.click("main button.add-row")
        driver.type(QUICK_ADD + ' input[aria-label="Task name"]', task)
        driver.click(QUICK_ADD + ' button[type="submit"]')
        wait_for("the saved remote task dialog to close", lambda: not driver.locate(QUICK_ADD))
        driver.click_named("main button[data-open-task] > span > span:first-child", task)
        fixture = profile / filename
        fixture.write_bytes(contents)
        driver.type('section[aria-label="Attachments"] input[type="file"]', str(fixture))
        driver.element(f'button[aria-label="Preview {filename}"]')
        driver.click('button[aria-label="Close Task Details"]')
        driver.click('nav[aria-label="Main"] button[aria-label="More Options"]')
        driver.click_named('[role="menuitem"]', "Sync Now")

        def uploaded():
            manifest = share / "taskies-sync-v1.json"
            with suppress(FileNotFoundError):
                return filename in manifest.read_text() and any(
                    path.read_bytes() == contents for path in share.glob("taskies-file-*")
                )
            return False

        wait_for("the WebDAV server to store the attachment metadata and bytes", uploaded, timeout=60)
    print("The server received the attachment. Opening a separate reader profile.", flush=True)

    with installed_profile(binary) as (driver, profile, receipt):
        connect_fixture(driver, url, account)
        driver.click_named('nav[aria-label="Main"] a[href^="/projects/"] span.truncate', project)
        driver.click_named("main button[data-open-task] > span > span:first-child", task)
        driver.click(f'button[aria-label="Preview {filename}"]')
        dialog = f'dialog[open][aria-label="Preview {filename}"]'
        details = 'section:is([aria-label="Attachment Details"], [aria-label="Preview Unavailable"])'
        wait_for("the remote attachment name and Save File-only action", lambda: driver.run(
            "const dialog = document.querySelector(arguments[0]); "
            "const image = dialog?.querySelector('img'); "
            "if (image?.naturalWidth) image.dispatchEvent(new Event('error')); "
            "const details = dialog?.querySelector(arguments[1]); "
            "return details?.querySelector('dd')?.textContent === arguments[2] "
            "&& [...details.querySelectorAll('button')].map(button => button.textContent.trim()).join() "
            "=== 'Save File';", dialog, details, filename,
        ), timeout=45)
        driver.click(dialog + ' button[aria-label="Close Preview"]')
        wait_for("the remote attachment dialog to close", lambda: not driver.locate(dialog))
        if receipt.exists() or list((profile / "cache").rglob("opened-attachments/*/*")):
            raise RuntimeError("The remote attachment should not dispatch or stage a file")
    print("The server-sourced attachment offered Save File only and opened nothing.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="Installed Taskies binary or shipped AppImage")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--launch-only", action="store_true", help="Verify only the packaged app starts")
    mode.add_argument("--webdav", action="store_true", help="Verify a server-sourced attachment in two profiles")
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        parser.error("provide an executable installed Taskies binary or AppImage")
    if sys.platform != "linux" or not os.environ.get("DISPLAY"):
        parser.error("run on Linux inside a desktop session or xvfb-run")
    requirements = ["WebKitWebDriver", "dbus-run-session", "gnome-keyring-daemon", "gdbus"]
    if not args.launch_only:
        requirements.extend(("gio", "xdg-mime", "xdg-open"))
    for command in requirements:
        if not shutil.which(command):
            parser.error(f"{command} is required")
    if args.webdav:
        exercise_remote(binary)
    else:
        with installed_profile(binary, observe=not args.launch_only) as (driver, profile, receipt):
            if receipt is not None:
                exercise(driver, profile, receipt)


if __name__ == "__main__":
    main()
