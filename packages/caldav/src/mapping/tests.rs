use jiff::civil::{date, time};
use taskies_domain::{Due, Label, Link, LinkApp, NewLabel, NewTask, Recurrence, Task, tree};

use crate::fixtures::{FIXTURES, ICLOUD, NEXTCLOUD, RADICALE, TASKS_ORG, UNSUPPORTED};
use crate::ical::{parse, print};
use crate::mapping::{Mapping, read, write};

const NOW: i64 = 1_796_376_600_000; // 2026-12-04T09:30:00Z

fn mapping(zone: Option<&str>) -> Mapping {
    Mapping {
        project_id: "work".to_owned(),
        zone: zone.map(str::to_owned),
        labels: vec![label("l-work", "work")],
        now: NOW,
        ..Mapping::default()
    }
}

fn label(id: &str, name: &str) -> Label {
    NewLabel {
        name: name.to_owned(),
        ..NewLabel::default()
    }
    .create(id.to_owned(), 0)
    .expect("label")
}

fn task(title: &str) -> Task {
    NewTask {
        project_id: "work".to_owned(),
        title: title.to_owned(),
        ..NewTask::default()
    }
    .create("t1".to_owned(), NOW)
    .expect("task")
}

/// Lines of `after` that `before` does not have.
fn added(before: &str, after: &str) -> Vec<String> {
    let old: Vec<&str> = before.split("\r\n").collect();
    after
        .split("\r\n")
        .filter(|line| !old.contains(line))
        .map(str::to_owned)
        .collect()
}

#[test]
fn reads_a_nextcloud_task() {
    let remote = read(NEXTCLOUD, &mapping(None), None).expect("reads");
    let task = remote.task;
    assert_eq!(task.id, "4f2b3c9e-8a7d-4e21-9b0c-1d2e3f4a5b6c");
    assert_eq!(task.project_id, "work");
    assert_eq!(task.title, "Prepare the quarterly report, draft 2");
    assert_eq!(
        task.notes,
        "Numbers from the café sales sheet; check the totals for Zürich and München before sending.\nSecond line."
    );
    assert_eq!(task.due, Some(Due::day(date(2026, 12, 11))));
    assert_eq!(task.start, Some(Due::day(date(2026, 12, 7))));
    assert_eq!(task.priority, 2);
    assert_eq!(task.parent_id.as_deref(), Some("9a8b7c6d-parent"));
    assert_eq!(task.completed_at, None);
    assert_eq!(task.created_at, 1_795_162_500_000);
    assert_eq!(task.updated_at, 1_796_146_245_000);
    // "Work" matches the label "work"; "Home office" becomes the new label "Home-office".
    assert_eq!(task.labels, ["l-work", "caldav-home-office"]);
    assert_eq!(remote.labels.len(), 1);
    assert_eq!(remote.labels[0].name, "Home-office");
    assert_eq!(remote.rule, None);
}

#[test]
fn keeps_device_fields_of_the_local_copy() {
    let mut local = read(NEXTCLOUD, &mapping(None), None).expect("reads").task;
    local.links.push(Link {
        app: LinkApp::Habits,
        server: "https://habits.example".into(),
        id: "walk".into(),
    });
    local.section_id = Some("s1".to_owned());
    local.estimate_minutes = Some(30);
    local.order = 7.5;
    let task = read(NEXTCLOUD, &mapping(None), Some(&local))
        .expect("reads")
        .task;
    assert_eq!(task.links, local.links);
    assert_eq!(task.section_id.as_deref(), Some("s1"));
    assert_eq!(task.estimate_minutes, Some(30));
    assert_eq!(task.order, 7.5);
}

#[test]
fn maps_priorities_as_the_table_says() {
    for (value, expected) in [
        ("0", 4),
        ("1", 1),
        ("4", 1),
        ("5", 2),
        ("6", 3),
        ("9", 3),
        ("x", 4),
    ] {
        let ics = NEXTCLOUD.replace("PRIORITY:5", &format!("PRIORITY:{value}"));
        assert_eq!(
            read(&ics, &mapping(None), None)
                .expect("reads")
                .task
                .priority,
            expected,
            "{value}"
        );
    }
    let mut task = task("Plan");
    for (priority, line) in [
        (1, Some("PRIORITY:1")),
        (2, Some("PRIORITY:5")),
        (3, Some("PRIORITY:9")),
        (4, None),
    ] {
        task.priority = priority;
        let ics = write(None, &task, &mapping(None)).expect("writes");
        match line {
            Some(line) => assert!(ics.contains(&format!("{line}\r\n")), "{priority}"),
            None => assert!(!ics.contains("PRIORITY"), "{priority}"),
        }
    }
}

#[test]
fn reads_timed_dues_in_the_user_zone() {
    let berlin = read(RADICALE, &mapping(Some("Europe/Berlin")), None)
        .expect("reads")
        .task;
    assert_eq!(
        berlin.due,
        Some(Due::at(date(2026, 12, 4), time(9, 0, 0, 0)))
    );
    let new_york = read(RADICALE, &mapping(Some("America/New_York")), None)
        .expect("reads")
        .task;
    assert_eq!(
        new_york.due,
        Some(Due::at(date(2026, 12, 4), time(3, 0, 0, 0)))
    );
    let floating = read(RADICALE, &mapping(None), None).expect("reads").task;
    assert_eq!(
        floating.due,
        Some(Due::at(date(2026, 12, 4), time(9, 0, 0, 0)))
    );
    // IN-PROCESS is open; PRIORITY:9 is p3.
    assert_eq!(berlin.completed_at, None);
    assert_eq!(berlin.priority, 3);
}

#[test]
fn reads_utc_dues_in_the_user_zone() {
    let ics = TASKS_ORG.replace("DUE;VALUE=DATE:20261207", "DUE:20261207T080000Z");
    let task = read(&ics, &mapping(Some("Asia/Tokyo")), None)
        .expect("reads")
        .task;
    assert_eq!(
        task.due,
        Some(Due::at(date(2026, 12, 7), time(17, 0, 0, 0)))
    );
}

#[test]
fn reads_a_completed_icloud_task() {
    let task = read(ICLOUD, &mapping(Some("America/New_York")), None)
        .expect("reads")
        .task;
    assert_eq!(task.completed_at, Some(1_796_249_400_000));
    assert_eq!(
        task.due,
        Some(Due::at(date(2026, 12, 2), time(17, 0, 0, 0)))
    );
    assert_eq!(task.order, 3.0);
    assert_eq!(task.priority, 4);
}

#[test]
fn reads_a_tasks_org_recurring_task() {
    let mut local = task("old");
    local.id = "2617748319384625012".to_owned();
    local.recurrence = Some(Recurrence::new("FREQ=WEEKLY;BYDAY=MO,TH", true).expect("rule"));
    let remote = read(TASKS_ORG, &mapping(None), Some(&local)).expect("reads");
    let recurrence = remote.task.recurrence.expect("recurs");
    assert_eq!(recurrence.rule, "FREQ=WEEKLY;BYDAY=MO,TH");
    // "Repeat after completion" is not on the wire, so the local choice stays.
    assert!(recurrence.from_completion);
    assert_eq!(remote.task.title, "Water the plants 🌱");
    assert_eq!(remote.task.order, 722_091_134.0);
}

#[test]
fn displays_unusable_titles_without_changing_the_original_summary() {
    let long = "🌱".repeat(501);
    for original in [None, Some("  "), Some(long.as_str())] {
        let summary = original.map_or_else(String::new, |title| format!("SUMMARY:{title}\r\n"));
        let ics = format!(
            "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:task\r\n{summary}END:VTODO\r\nEND:VCALENDAR\r\n"
        );
        let mut task = read(&ics, &mapping(None), None).expect("reads").task;
        let expected = if original == Some(long.as_str()) {
            "🌱".repeat(500)
        } else {
            "Untitled Task".to_owned()
        };
        assert_eq!(task.title, expected);
        task.notes = "Keep the original title".to_owned();
        let written = write(Some(&ics), &task, &mapping(None)).expect("writes");
        let calendar = parse(&written).expect("parses");
        assert_eq!(calendar.components[0].text("SUMMARY").as_deref(), original);
        assert!(written.contains("DESCRIPTION:Keep the original title"));
        task.title = "Renamed".to_owned();
        let renamed = write(Some(&written), &task, &mapping(None)).expect("renames");
        assert!(renamed.contains("SUMMARY:Renamed\r\n"));
    }
}

#[test]
fn keeps_an_unsupported_rule_read_only() {
    let remote = read(UNSUPPORTED, &mapping(Some("UTC")), None).expect("reads");
    assert_eq!(remote.task.recurrence, None);
    assert_eq!(
        remote.rule.as_deref(),
        Some("FREQ=YEARLY;BYMONTH=3,10;BYDAY=-1SU")
    );
    // The master VTODO is read, not the RECURRENCE-ID override.
    assert_eq!(remote.task.title, "Check the smoke alarms");

    let mut edited = remote.task.clone();
    edited.title = "Check the smoke and CO alarms".to_owned();
    edited.updated_at = NOW;
    let ics = write(Some(UNSUPPORTED), &edited, &mapping(Some("UTC"))).expect("writes");
    assert!(ics.contains("RRULE:FREQ=YEARLY;BYMONTH=3,10;BYDAY=-1SU\r\n"));
    assert!(ics.contains("RECURRENCE-ID:20271031T143000Z\r\n"));
    assert!(ics.contains("SUMMARY:Check the smoke and CO alarms\r\n"));
    assert!(ics.contains("DUE:20270328T143000Z\r\n"));
}

#[test]
fn a_rule_without_a_due_date_stays_read_only() {
    let ics = TASKS_ORG.replace("DUE;VALUE=DATE:20261207\r\n", "");
    let remote = read(&ics, &mapping(None), None).expect("reads");
    assert_eq!(remote.task.recurrence, None);
    assert_eq!(remote.rule.as_deref(), Some("FREQ=WEEKLY;BYDAY=MO,TH"));
    let written = write(Some(&ics), &remote.task, &mapping(None)).expect("writes");
    assert_eq!(written, ics);
}

#[test]
fn writing_an_unchanged_task_returns_the_same_bytes() {
    for fixture in FIXTURES {
        for zone in [None, Some("Europe/Berlin"), Some("America/New_York")] {
            let mapping = mapping(zone);
            let remote = read(fixture, &mapping, None).expect("reads");
            let mut mapping = mapping;
            mapping.labels.extend(remote.labels);
            assert_eq!(
                write(Some(fixture), &remote.task, &mapping).expect("writes"),
                fixture
            );
        }
    }
}

#[test]
fn an_edit_rewrites_only_the_changed_lines() {
    let mapping = mapping(Some("Europe/Berlin"));
    let mut task = read(RADICALE, &mapping, None).expect("reads").task;
    task.title = "Call the plumber about the leak".to_owned();
    task.updated_at = NOW;
    let ics = write(Some(RADICALE), &task, &mapping).expect("writes");
    assert_eq!(
        added(RADICALE, &ics),
        [
            "LAST-MODIFIED:20261204T093000Z",
            "DTSTAMP:20261204T093000Z",
            "SUMMARY:Call the plumber about the leak",
        ]
    );
    // Everything else survives, in place: the zone, the attendee, the alarm, X- lines.
    let removed = added(&ics, RADICALE);
    assert_eq!(removed.len(), 3);
    assert!(ics.contains("X-MOZ-GENERATION:3\r\n"));
    assert!(ics.contains("BEGIN:VALARM\r\nACTION:DISPLAY\r\n"));
    assert!(ics.contains("ATTENDEE;CN=\"Doe, Jane\";PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT:mailto:j\r\n ane@example.com\r\n"));
}

#[test]
fn a_moved_due_keeps_its_zone() {
    let mapping = mapping(Some("America/New_York"));
    let mut task = read(RADICALE, &mapping, None).expect("reads").task;
    task.due = Some(Due::at(date(2026, 12, 5), time(4, 0, 0, 0)));
    let ics = write(Some(RADICALE), &task, &mapping).expect("writes");
    assert!(ics.contains("DUE;TZID=Europe/Berlin:20261205T100000\r\n"));
    // The server's VTIMEZONE stays; no second one is added.
    assert_eq!(ics.matches("BEGIN:VTIMEZONE").count(), 1);
}

#[test]
fn new_tasks_carry_the_user_zone() {
    let mapping = mapping(Some("Europe/Berlin"));
    let mut task = task("Book flights, hotel; car");
    task.due = Some(Due::at(date(2026, 12, 10), time(18, 30, 0, 0)));
    task.start = Some(Due::day(date(2026, 12, 8)));
    task.notes = "Line one\nLine two".to_owned();
    task.labels = vec!["l-work".to_owned()];
    task.parent_id = Some("p1".to_owned());
    let ics = write(None, &task, &mapping).expect("writes");
    for line in [
        "PRODID:-//Taskies//Taskies//EN",
        "UID:t1",
        r"SUMMARY:Book flights\, hotel\; car",
        r"DESCRIPTION:Line one\nLine two",
        "DUE;TZID=Europe/Berlin:20261210T183000",
        "DTSTART;VALUE=DATE:20261208",
        "CATEGORIES:work",
        "RELATED-TO:p1",
        "STATUS:NEEDS-ACTION",
        "CREATED:20261204T093000Z",
        "X-APPLE-SORT-ORDER:0",
        "BEGIN:VTIMEZONE",
        "TZID:Europe/Berlin",
    ] {
        assert!(ics.contains(&format!("{line}\r\n")), "{line}\n{ics}");
    }
    let calendar = parse(&ics).expect("parses");
    assert_eq!(calendar.components[0].name, "VTIMEZONE");
    assert_eq!(read(&ics, &mapping, Some(&task)).expect("reads").task, task);
}

#[test]
fn new_tasks_without_a_zone_float() {
    let mut task = task("Stretch");
    task.due = Some(Due::at(date(2026, 12, 10), time(7, 0, 0, 0)));
    let ics = write(None, &task, &mapping(None)).expect("writes");
    assert!(ics.contains("DUE:20261210T070000\r\n"));
    assert!(!ics.contains("VTIMEZONE"));
    let utc = write(None, &task, &mapping(Some("UTC"))).expect("writes");
    assert!(utc.contains("DUE:20261210T070000Z\r\n"));
}

#[test]
fn completing_a_recurring_task_moves_its_due() {
    let mapping = mapping(None);
    let task = read(TASKS_ORG, &mapping, None).expect("reads").task;
    let completion = tree::complete(
        &[task],
        "2617748319384625012",
        NOW,
        date(2026, 12, 4).at(10, 30, 0, 0),
    )
    .expect("completes");
    let moved = &completion.changed[0];
    assert_eq!(moved.completed_at, None);
    let ics = write(Some(TASKS_ORG), moved, &mapping).expect("writes");
    assert!(ics.contains("DUE;VALUE=DATE:20261210\r\n"), "{ics}");
    assert!(ics.contains("STATUS:NEEDS-ACTION\r\n"));
    assert!(!ics.contains("COMPLETED"));
    assert!(ics.contains("RRULE:FREQ=WEEKLY;BYDAY=MO,TH\r\n"));
    assert!(ics.contains("X-TASKS-ORG-UNKNOWN;X-PARAM=keep:value from a newer Tasks.org\r\n"));
}

#[test]
fn completing_and_reopening_a_one_off_task() {
    let mapping = mapping(None);
    let mut task = read(NEXTCLOUD, &mapping, None).expect("reads").task;
    task.completed_at = Some(NOW);
    task.updated_at = NOW;
    let done = write(Some(NEXTCLOUD), &task, &mapping).expect("writes");
    assert!(done.contains("STATUS:COMPLETED\r\nPERCENT-COMPLETE:100\r\n"));
    assert!(done.contains("COMPLETED:20261204T093000Z\r\n"));
    task.completed_at = None;
    let open = write(Some(&done), &task, &mapping).expect("writes");
    assert!(open.contains("STATUS:NEEDS-ACTION\r\n"));
    assert!(!open.contains("PERCENT-COMPLETE"));
    assert!(!open.contains("COMPLETED:"));
}

#[test]
fn removing_fields_removes_their_properties() {
    let mapping = mapping(None);
    let mut task = read(NEXTCLOUD, &mapping, None).expect("reads").task;
    task.labels.clear();
    task.parent_id = None;
    task.notes = String::new();
    task.start = None;
    let ics = write(Some(NEXTCLOUD), &task, &mapping).expect("writes");
    for name in ["CATEGORIES", "RELATED-TO", "DESCRIPTION", "DTSTART"] {
        assert!(!ics.contains(name), "{name}");
    }
    assert!(ics.contains("X-OC-HIDESUBTASKS:0\r\n"));
}

#[test]
fn setting_and_clearing_a_recurrence() {
    let mapping = mapping(None);
    let mut task = read(NEXTCLOUD, &mapping, None).expect("reads").task;
    task.recurrence =
        Some(Recurrence::new("FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=11", true).expect("rule"));
    let ics = write(Some(NEXTCLOUD), &task, &mapping).expect("writes");
    assert!(ics.contains("RRULE:FREQ=MONTHLY;BYMONTHDAY=11\r\n"));
    task.recurrence = None;
    let cleared = write(Some(&ics), &task, &mapping).expect("writes");
    assert!(!cleared.contains("RRULE"));
}

#[test]
fn a_rule_with_a_from_part_stays_as_written() {
    let ics = TASKS_ORG.replace(
        "RRULE:FREQ=WEEKLY;BYDAY=MO,TH",
        "RRULE:FREQ=WEEKLY;BYDAY=MO,TH;FROM=COMPLETION",
    );
    let task = read(&ics, &mapping(None), None).expect("reads").task;
    assert!(task.recurrence.is_none());
    assert_eq!(
        write(Some(&ics), &task, &mapping(None)).expect("writes"),
        ics
    );
}

#[test]
fn rejects_resources_without_a_task() {
    let event = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    assert!(read(event, &mapping(None), None).is_err());
    let nameless = "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nSUMMARY:x\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
    assert!(read(nameless, &mapping(None), None).is_err());
    let printed = print(&parse(nameless).expect("parses"));
    assert_eq!(printed, nameless);
}
