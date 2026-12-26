"""Synthetic accessibility and calendar fixtures for the installed DAVx⁵ harness."""

import unittest
from unittest.mock import Mock
from xml.etree import ElementTree

from roundtrip import (
    LOCAL_NOTES, REMOTE_NOTES, Radicale, button, collection_or_refresh, collection_switch,
    collection_ui_summary, fixture_account_name, has_exact_utc_time,
)


def tree(*nodes):
    return ElementTree.fromstring("<hierarchy>" + "".join(nodes) + "</hierarchy>")


APP = 'package="at.bitfire.davdroid" enabled="true"'
OTHER = 'package="example.other" enabled="true"'


class SelectorsTest(unittest.TestCase):
    def test_targets_clickable_parent_of_compose_label(self):
        root = tree(
            f'<node {APP} clickable="true" bounds="[0,10][90,60]">'
            f'<node {APP} text="Synchronize now" content-desc="Synchronize now, Synchronize now" />'
            "</node>",
        )
        self.assertEqual(button(root, "Synchronize now"), (45, 35))

    def test_refuses_ambiguous_or_unrelated_buttons(self):
        root = tree(
            f'<node {APP} text="Login" clickable="true" bounds="[1,1][100,100]" />',
            f'<node {APP} text="Login" clickable="true" bounds="[101,101][200,200]" />',
            f'<node {OTHER} text="Finish" clickable="true" bounds="[101,101][200,200]" />',
        )
        self.assertIsNone(button(root, "Login"))
        self.assertIsNone(button(root, "Finish"))

    def test_finds_switch_only_in_the_fixture_collection(self):
        root = tree(
            f'<node {APP}><node {APP} text="Other account" />'
            f'<node {APP} content-desc="synchronize this collection" checkable="true"'
            ' checked="true" bounds="[10,10][40,40]" /></node>',
            f'<node {APP}><node {APP} text="Taskies DAVx Smoke Test, tasks" />'
            f'<node {APP} content-desc="synchronize this collection" checkable="true"'
            ' checked="false" bounds="[50,50][80,80]" /></node>',
        )
        self.assertEqual(collection_switch(root), (False, (65, 65)))
        self.assertEqual(collection_or_refresh(root), ("collection", (False, (65, 65))))

    def test_finds_compose_switch_when_state_and_description_are_separate(self):
        root = tree(
            f'<node {APP}><node {APP} text="Taskies DAVx Smoke Test" />'
            f'<node {APP} class="android.widget.Switch" checkable="true" checked="true"'
            ' bounds="[250,195][307,236]">'
            f'<node {APP} content-desc="synchronize this collection" checkable="false"'
            ' checked="false" bounds="[252,200][304,232]" /></node></node>',
        )
        self.assertEqual(collection_switch(root), (True, (278, 216)))

    def test_ignores_checkable_state_outside_the_label_bounds(self):
        root = tree(
            f'<node {APP}><node {APP} text="Taskies DAVx Smoke Test" />'
            f'<node {APP} class="android.widget.Switch" checkable="true" checked="true"'
            ' bounds="[250,300][307,340]" />'
            f'<node {APP} content-desc="synchronize this collection" checkable="false"'
            ' bounds="[252,200][304,232]" /></node>',
        )
        self.assertIsNone(collection_switch(root))
        self.assertIn("Switch (250, 300, 307, 340) [enabled,checkable,checked]", collection_ui_summary(root))

    def test_refreshes_an_empty_already_selected_caldav_page(self):
        root = tree(
            f'<node {APP} text="CalDAV" selected="true" />',
            f'<node {APP} text="Refresh list" clickable="true" bounds="[50,50][80,80]" />',
        )
        self.assertIsNone(collection_switch(root))
        self.assertEqual(collection_or_refresh(root), ("refresh", (65, 65)))

    def test_timeout_summary_excludes_arbitrary_text(self):
        root = tree(
            f'<node {APP} text="CalDAV" selected="true" />',
            f'<node {APP} content-desc="private label" />',
            f'<node {APP} text="Refresh list" password="true" />',
            f'<node {OTHER} text="CardDAV" />',
        )
        self.assertEqual(collection_ui_summary(root), "CalDAV [enabled, selected]")

    def test_requires_fixture_account_on_finish_page(self):
        name = f'<node {APP} text="tester" class="android.widget.EditText" password="false" />'
        finish = f'<node {APP} text="Finish" clickable="true" bounds="[1,1][20,20]" />'
        self.assertEqual(fixture_account_name(tree(name, finish)), "tester")
        self.assertIsNone(fixture_account_name(tree(name)))
        self.assertIsNone(fixture_account_name(tree(name.replace("tester", "other-account"), finish)))


class CalendarTimesTest(unittest.TestCase):
    def test_accepts_only_equivalent_explicit_utc_representations(self):
        for header, value in (
            (b"DUE", b"20270107T170000Z"),
            (b"DUE;TZID=UTC", b"20270107T170000"),
            (b"DUE;TZID=Etc/UTC", b"20270107T170000Z"),
            (b'DUE;VALUE=DATE-TIME;TZID="Etc/UTC"', b"20270107T170000"),
        ):
            with self.subTest(header=header):
                self.assertTrue(has_exact_utc_time([header + b":" + value], b"DUE", b"20270107T170000"))

        for line in (
            b"DUE:20270107T170000",
            b"DUE;TZID=America/Toronto:20270107T170000",
            b"DUE;TZID=UTC:20270107T170100",
            b"DUE;VALUE=DATE:20270107",
            b"DUE;TZID=UTC;VALUE=DATE:20270107T170000",
            b"DUE;TZID=UTC;TZID=UTC:20270107T170000",
            b"DUE;TZID=America/Toronto:20270107T170000Z",
            b"DTSTART:20270107T170000Z",
        ):
            with self.subTest(line=line):
                self.assertFalse(has_exact_utc_time([line], b"DUE", b"20270107T170000"))
        self.assertFalse(has_exact_utc_time([], b"DUE", b"20270107T170000"))
        self.assertFalse(has_exact_utc_time([b"DUE:20270107T170000Z"] * 2, b"DUE", b"20270107T170000"))

    def test_independent_edit_preserves_zoned_dates_and_uses_the_observed_etag(self):
        calendar = Radicale("opentasks")
        calendar.request = Mock()
        body = (
            b"BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:taskies-installed-davx-bridge\r\n"
            b"SUMMARY:Taskies DAVx Bridge Task\r\n"
            + f"DESCRIPTION:{LOCAL_NOTES}\r\n".encode()
            + b"DTSTART;TZID=UTC:20270107T150000\r\nDUE;TZID=UTC:20270107T170000\r\n"
            b"RRULE:FREQ=WEEKLY\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
        )
        url = calendar.collection + "bridge.ics"
        calendar.edit_independently(url, body, '"seed-etag"')
        calendar.request.assert_called_once_with(
            "PUT", url, {"If-Match": '"seed-etag"', "Content-Type": "text/calendar"},
            body.replace(LOCAL_NOTES.encode(), REMOTE_NOTES.encode()),
        )

    def test_independent_edit_uses_the_vtodo_dates_in_the_observed_opentasks_format(self):
        calendar = Radicale("opentasks")
        calendar.request = Mock()
        body = (
            b"BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:Etc/UTC\r\nBEGIN:STANDARD\r\n"
            b"DTSTART:16010101T000000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0000\r\n"
            b"END:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VTODO\r\n"
            b"UID:taskies-installed-davx-bridge\r\nSUMMARY:Taskies DAVx Bridge Task\r\n"
            + f"DESCRIPTION:{LOCAL_NOTES}\r\n".encode()
            + b"DTSTART;TZID=Etc/UTC:20270107T150000Z\r\nDUE;TZID=Etc/UTC:20270107T170000Z\r\n"
            b"RRULE:FREQ=WEEKLY\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
        )
        url = calendar.collection + "bridge.ics"
        calendar.edit_independently(url, body, '"fixture"')
        calendar.request.assert_called_once_with(
            "PUT", url, {"If-Match": '"fixture"', "Content-Type": "text/calendar"},
            body.replace(LOCAL_NOTES.encode(), REMOTE_NOTES.encode()),
        )

    def test_independent_edit_rejects_lost_due_before_http_write(self):
        calendar = Radicale("opentasks")
        calendar.request = Mock()
        with self.assertRaisesRegex(AssertionError, "DUE"):
            calendar.edit_independently(calendar.collection + "bridge.ics", b"BEGIN:VTODO\r\n", '"fixture"')
        calendar.request.assert_not_called()


if __name__ == "__main__":
    unittest.main()
