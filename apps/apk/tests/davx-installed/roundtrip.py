"""Exercise the installed DAVx⁵ stack on the isolated Native CI emulator."""

import argparse
import base64
import os
from pathlib import Path
import re
import shlex
import subprocess
import time
from urllib.error import HTTPError
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree

DAVX = "at.bitfire.davdroid"
TASKIES = "app.taskies"
LIST = "Taskies DAVx Smoke Test"
TOKEN = "taskies-installed-davx-bridge"
LOCAL_NOTES = "Created through the Taskies native bridge."
REMOTE_NOTES = "Edited by an independent CalDAV client."
DUMP = "/sdcard/taskies-davx-roundtrip.xml"
PERMISSIONS = {
    "opentasks": ("org.dmfs.permission.READ_TASKS", "org.dmfs.permission.WRITE_TASKS"),
    "jtx-board": ("at.techbee.jtx.permission.READ", "at.techbee.jtx.permission.WRITE"),
}


def bounds(node):
    match = re.fullmatch(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds", ""))
    return tuple(map(int, match.groups())) if match else None


def center(node):
    if (box := bounds(node)) is None:
        return None
    left, top, right, bottom = box
    return ((left + right) // 2, (top + bottom) // 2) if left < right and top < bottom else None


def label(node, value):
    # Compose can merge multiple text and content-description values into one node.
    return any(value in node.get(attribute, "").split(", ") for attribute in ("text", "content-desc"))


def button(tree, value, package=DAVX):
    parents = {child: parent for parent in tree.iter() for child in parent}
    targets = set()
    for node in tree.iter("node"):
        if node.get("package") != package or not label(node, value):
            continue
        while node is not None and node.get("package") == package:
            if node.get("clickable") == "true" and node.get("enabled") == "true":
                if (point := center(node)) is not None:
                    targets.add(point)
                break
            node = parents.get(node)
    return next(iter(targets)) if len(targets) == 1 else None


def fixture_switch_row(tree):
    parents = {child: parent for parent in tree.iter() for child in parent}
    for node in tree.iter("node"):
        if node.get("package") != DAVX or not label(node, LIST):
            continue
        while node is not None and node.get("package") == DAVX:
            descriptions = [
                child for child in node.iter("node")
                if child.get("package") == DAVX and label(child, "synchronize this collection")
            ]
            if descriptions:
                if len(descriptions) == 1:
                    yield node, descriptions[0]
                break
            node = parents.get(node)


def collection_switch(tree):
    targets = set()
    for row, description in fixture_switch_row(tree):
        if (point := center(description)) is None:
            continue
        x, y = point
        for control in row.iter("node"):
            if (control.get("package") != DAVX or control.get("enabled") != "true"
                    or control.get("checkable") != "true"):
                continue
            if (area := bounds(control)) is not None:
                left, top, right, bottom = area
                if left <= x < right and top <= y < bottom:
                    targets.add((control.get("checked") == "true", point))
    return next(iter(targets)) if len(targets) == 1 else None


def collection_or_refresh(tree):
    if (collection := collection_switch(tree)) is not None:
        return "collection", collection
    if (refresh := button(tree, "Refresh list")) is not None:
        return "refresh", refresh
    return None


def collection_ui_summary(tree):
    # Keep only controls from the pinned DAVx UI and the fixture collection name.
    labels = ("CalDAV", "CardDAV", "Refresh list", "Synchronize now", LIST, "synchronize this collection")
    entries = []
    for node in tree.iter("node"):
        if node.get("package") != DAVX or node.get("password") == "true":
            continue
        names = [name for name in labels if label(node, name)]
        if names:
            flags = [flag for flag in ("enabled", "clickable", "selected", "checkable", "checked")
                     if node.get(flag) == "true"]
            entries.append(f"{', '.join(names)} [{', '.join(flags)}]")
            if len(entries) == 12:
                break
    for row, _ in fixture_switch_row(tree):
        row_entries = []
        for node in row.iter("node"):
            if node.get("package") != DAVX or node.get("password") == "true":
                continue
            if len(row_entries) == 12:
                break
            kind = node.get("class", "")
            if not re.fullmatch(r"android\.(?:widget|view)\.[A-Za-z]{1,30}", kind):
                kind = "node"
            flags = ",".join(flag for flag in ("enabled", "clickable", "checkable", "checked")
                             if node.get(flag) == "true")
            row_entries.append(f"{kind.rsplit('.', 1)[-1]} {bounds(node)} [{flags}]")
        entries.append(f"fixture row: {', '.join(row_entries)}")
        break
    return "; ".join(entries) or "no recognized DAVx controls"


def fixture_account_name(tree):
    if button(tree, "Finish") is None:
        return None
    names = {
        node.get("text", "") for node in tree.iter("node")
        if node.get("package") == DAVX and node.get("class") == "android.widget.EditText"
        and node.get("password") != "true" and node.get("enabled") == "true"
    }
    names = {name for name in names if re.fullmatch(r"tester(?:@[\w.:-]+)?", name)}
    return next(iter(names)) if len(names) == 1 else None


class Android:
    def __init__(self, serial, evidence):
        self.command = ["adb", "-s", serial]
        self.evidence = evidence

    def run(self, *args, timeout=25):
        return subprocess.run(
            [*self.command, *args], check=True, timeout=timeout,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ).stdout

    def shell(self, *args, timeout=25):
        return self.run("shell", shlex.join(args), timeout=timeout)

    def hierarchy(self):
        try:
            output = self.shell("uiautomator", "dump", DUMP)
            if b"dumped" not in output:
                return None
            return ElementTree.fromstring(self.run("exec-out", "cat", DUMP))
        except (subprocess.SubprocessError, ElementTree.ParseError):
            return None

    def wait(self, stage, inspect, seconds=55):
        end = time.monotonic() + seconds
        summary = "no accessibility hierarchy"
        while time.monotonic() < end:
            if (root := self.hierarchy()) is not None:
                if (result := inspect(root)) is not None:
                    return result
                summary = collection_ui_summary(root)
            time.sleep(0.4)
        raise AssertionError(f"Android UI did not reach {stage}. DAVx controls: {summary}.")

    def tap(self, point):
        self.shell("input", "tap", *(str(value) for value in point))

    def tap_label(self, value):
        self.tap(self.wait(value, lambda root: button(root, value)))

    def capture(self, stage):
        (self.evidence / f"{stage}.png").write_bytes(self.run("exec-out", "screencap", "-p"))

    def provision(self, provider, device_url):
        for permission in ("android.permission.READ_CALENDAR", "android.permission.WRITE_CALENDAR", *PERMISSIONS[provider]):
            self.shell("pm", "grant", DAVX, permission)
        for permission in PERMISSIONS[provider]:
            self.shell("pm", "grant", TASKIES, permission)
        self.shell(
            "am", "start", "-W", "-n", f"{DAVX}/{DAVX}.ui.setup.LoginActivity",
            "-d", device_url,
            "--es", "username", "tester", "--es", "password", "tester-pass",
        )
        self.tap_label("Login")
        account = self.wait("the disposable DAVx⁵ account name", fixture_account_name)
        self.tap_label("Finish")
        # Pinned DAVx opens CalDAV first after Finish. Its selected tab need not be clickable.
        action, target = self.wait("the DAVx collection or Refresh list", collection_or_refresh)
        if action == "refresh":
            print("DAVx has not displayed the test collection yet. Refreshing the list once.", flush=True)
            self.tap(target)
            target = self.wait("the disposable collection switch after refresh", collection_switch)
        checked, point = target
        if not checked:
            self.tap(point)
            self.wait(
                "the enabled disposable collection",
                lambda root: True if (state := collection_switch(root)) and state[0] else None,
            )
        self.sync()
        self.capture("davx-collection")
        return account

    def sync(self):
        self.tap_label("Synchronize now")

    def check_denied_permission(self, provider, account):
        granted = PERMISSIONS[provider]
        try:
            for permission in granted:
                self.shell("pm", "revoke", TASKIES, permission)
            self.instrument("refusesToReadAfterProviderPermissionIsRevoked", provider, account)
        finally:
            for permission in granted:
                self.shell("pm", "grant", TASKIES, permission)

    def instrument(self, method, provider, account):
        output = self.shell(
            "am", "instrument", "-w", "-e", "taskiesDavxFixture", "1",
            "-e", "provider", provider, "-e", "account", account,
            "-e", "class", f"app.taskies.DavxInstalledTest#{method}",
            "app.taskies.test/androidx.test.runner.AndroidJUnitRunner", timeout=95,
        )
        result = output.decode(errors="replace").replace("\r", "")
        (self.evidence / f"{method}.txt").write_text(result)
        if (
            not re.search(r"^OK \(1 test\)$", result, re.MULTILINE)
            or "INSTRUMENTATION_STATUS_CODE: -4" in result
            or "INSTRUMENTATION_STATUS_CODE: -3" in result
        ):
            raise AssertionError(f"The Taskies bridge test {method} did not pass.")


def task_fields(body):
    components = []
    fields = []
    tasks = 0
    for line in body.splitlines():
        name, _, value = line.upper().partition(b":")
        if name == b"BEGIN":
            if components == [b"VCALENDAR"] and value == b"VTODO":
                tasks += 1
            components.append(value)
        elif name == b"END":
            if not components or components.pop() != value:
                return []
        elif components == [b"VCALENDAR", b"VTODO"]:
            fields.append(line)
    return fields if not components and tasks == 1 else []


def has_exact_utc_time(lines, name, instant):
    # OpenTasks emits an explicit UTC TZID and can include a redundant Z suffix.
    values = []
    for line in lines:
        header, separator, value = line.partition(b":")
        prop, *parameters = header.upper().split(b";")
        if separator and prop == name:
            values.append((parameters, value))
    if len(values) != 1:
        return False
    parameters, value = values[0]
    if len(set(parameters)) != len(parameters):
        return False
    if b"VALUE=DATE-TIME" in parameters:
        parameters.remove(b"VALUE=DATE-TIME")
    if not parameters:
        return value == instant + b"Z"
    return (
        len(parameters) == 1
        and re.fullmatch(rb'TZID=("?)(?:UTC|ETC/UTC|GMT|ETC/GMT)\1', parameters[0]) is not None
        and value in (instant, instant + b"Z")
    )


class Radicale:
    def __init__(self, provider):
        self.collection = f"http://127.0.0.1:5232/tester/taskies-{provider}/"

    def request(self, method, url, headers=None, data=None):
        if not url.startswith(self.collection):
            raise AssertionError("The Radicale test URL left its fixture collection.")
        auth = base64.b64encode(b"tester:tester-pass").decode()
        request = Request(
            url, data=data, method=method,
            headers={"Authorization": f"Basic {auth}", **(headers or {})},
        )
        with urlopen(request, timeout=10) as response:
            return response.read(), response.headers

    def tasks(self):
        body, _ = self.request("PROPFIND", self.collection, {"Depth": "1"})
        output = []
        hrefs = {
            node.text for node in ElementTree.fromstring(body).findall(".//{DAV:}response/{DAV:}href")
            if node.text and urlsplit(node.text).path.endswith(".ics")
        }
        for href in hrefs:
            url = urljoin(self.collection, href)
            calendar, headers = self.request("GET", url)
            output.append((url, calendar, headers.get("ETag")))
        return output

    def find_written(self):
        end = time.monotonic() + 60
        while time.monotonic() < end:
            matches = [
                (url, calendar, etag) for url, calendar, etag in self.tasks()
                if f"UID:{TOKEN}".encode() in calendar.splitlines()
            ]
            if len(matches) > 1:
                raise AssertionError("More than one server copy has the Taskies fixture UID.")
            if matches:
                return matches[0]
            time.sleep(1)
        raise AssertionError("The Taskies bridge write did not reach Radicale.")

    def edit_independently(self, url, body, etag):
        assert etag, "Radicale did not return an ETag."
        lines = task_fields(body)
        expected = {
            "UID": f"UID:{TOKEN}".encode() in lines,
            "SUMMARY": b"SUMMARY:Taskies DAVx Bridge Task" in lines,
            "DESCRIPTION": f"DESCRIPTION:{LOCAL_NOTES}".encode() in lines,
            "DTSTART": has_exact_utc_time(lines, b"DTSTART", b"20270107T150000"),
            "DUE": has_exact_utc_time(lines, b"DUE", b"20270107T170000"),
            "RRULE": b"RRULE:FREQ=WEEKLY" in lines,
        }
        invalid = ", ".join(field for field, present in expected.items() if not present)
        assert not invalid, f"The outbound task lost or changed supported calendar fields: {invalid}."
        changed = body.replace(
            f"DESCRIPTION:{LOCAL_NOTES}".encode(), f"DESCRIPTION:{REMOTE_NOTES}".encode(), 1,
        )
        self.request("PUT", url, {"If-Match": etag, "Content-Type": "text/calendar"}, changed)

    def wait_for_delete(self, url):
        end = time.monotonic() + 60
        while time.monotonic() < end:
            try:
                self.request("GET", url)
            except HTTPError as error:
                if error.code == 404:
                    return
                raise
            time.sleep(1)
        raise AssertionError("The Taskies bridge deletion did not reach Radicale.")


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true":
        raise SystemExit("Run this harness on the disposable Native CI emulator.")
    parser = argparse.ArgumentParser()
    parser.add_argument("provider", choices=PERMISSIONS)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("test_apk", type=Path)
    parser.add_argument("device_url")
    args = parser.parse_args()
    device = Android("emulator-5554", args.evidence)
    assert device.shell("getprop", "ro.kernel.qemu").strip() == b"1"
    assert device.shell("getprop", "ro.product.cpu.abi").strip() == b"x86_64"
    calendar = Radicale(args.provider)
    try:
        device.run("install", str(args.test_apk))
        account = device.provision(args.provider, args.device_url)
        device.instrument("importsSeedAndCreatesWithoutDuplicatingOnRetry", args.provider, account)
        device.sync()
        url, contents, etag = calendar.find_written()
        (args.evidence / "outbound-fixture.ics").write_bytes(contents)
        before_denial = sorted(calendar.tasks())
        device.check_denied_permission(args.provider, account)
        assert sorted(calendar.tasks()) == before_denial, "Provider denial changed the CalDAV collection."
        calendar.edit_independently(url, contents, etag)
        device.sync()
        device.instrument("importsIndependentEditAndDeletesFromProvider", args.provider, account)
        device.sync()
        calendar.wait_for_delete(url)
        remaining = calendar.tasks()
        assert len(remaining) == 1, "The server did not keep only its original seed task."
        assert f"UID:taskies-seed-{args.provider}".encode() in remaining[0][1].splitlines()
        print(f"Installed {args.provider} bridged create, permission denial, independent edit, retry and deletion.")
    except (AssertionError, subprocess.SubprocessError):
        try:
            device.capture("roundtrip-failure")
        except subprocess.SubprocessError:
            pass
        raise


if __name__ == "__main__":
    main()
