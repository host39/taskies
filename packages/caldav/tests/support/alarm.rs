use taskies_domain::Reminder::{self, AtDue, AtStart, BeforeDue};
use taskies_domain::model::MAX_BEFORE;

use crate::fixtures::{RADICALE, TASKS_ORG};
use crate::ical::{Component, Property, parse, print};
use crate::mapping::alarm::{display_reminders, read};
use crate::mapping::master;

fn todo() -> Component {
    Component::new("VTODO")
        .push(Property::new("DTSTART", "20261202T100000Z"))
        .push(Property::new("DUE", "20261203T120000Z"))
}

fn alarm(trigger: &str) -> Component {
    parse(&format!("BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER{trigger}\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\n")).expect("alarm")
}

fn decode(trigger: &str) -> Option<Reminder> {
    let mut parent = todo();
    parent.components.push(alarm(trigger));
    read(&parent).next().map(|(_, reminder)| reminder)
}

#[test]
fn existing_client_alarms_are_recognized() {
    for (source, expected) in [(TASKS_ORG, AtDue), (RADICALE, BeforeDue { minutes: 15 })] {
        let calendar = parse(source).expect("calendar");
        let parent = &calendar.components[master(&calendar).expect("task")];
        assert_eq!(
            read(parent).collect::<Vec<_>>(),
            vec![(&parent.components[0], expected)]
        );
    }
}

#[test]
fn accepts_whole_minutes_only_and_defaults_to_start() {
    for trigger in [":PT0S", ";RELATED=START:+PT0M", ";value=duration:-P0D"] {
        assert_eq!(decode(trigger), Some(AtStart));
    }
    for (duration, minutes) in [
        ("-PT60S", 1),
        ("-PT01H", 60),
        ("-PT1H30M", 90),
        ("-PT2M120S", 4),
        ("-P1DT1H2M0S", 1502),
        ("-p2w", 20160),
        ("-P30D", MAX_BEFORE),
    ] {
        let trigger = format!(";related=\"end\";VALUE=duration:{duration}");
        assert_eq!(decode(&trigger), Some(BeforeDue { minutes }), "{duration}");
    }
}

#[test]
fn rejects_invalid_positive_fractional_overflowing_and_non_minute_durations() {
    for duration in [
        "",
        "P",
        "-PT",
        "-P1DT",
        "-PTM",
        "-PT1",
        "-PT1S",
        "-PT59S",
        "-PT2M1S",
        "-P1W1D",
        "-PT1H60S",
        "-PT2M1H",
        "-P1M",
        "-PT1.5M",
        "--PT1M",
        "-PT+2M",
        "-PT1M1M",
        "-PT120S ",
        "-PT🕒M",
        "-P5W",
        "-P30DT1M",
        "-PT43201M",
        "PT1M",
        "+PT60S",
        "-PT4294967295H",
        "-P4294967295D",
        "-P4294967295W",
        "-PT4294967296M",
    ] {
        assert_eq!(
            decode(&format!(";RELATED=END:{duration}")),
            None,
            "{duration}"
        );
    }
}

#[test]
fn leaves_ambiguous_parameters_and_unsupported_triggers_opaque() {
    for trigger in [
        ":-PT15M",
        ";RELATED=START:-PT1M",
        ";RELATED=DUE:PT0S",
        ";RELATED=:PT0S",
        ";RELATED=END,END:PT0S",
        ";RELATED=END;related=END:PT0S",
        ";VALUE=DURATION;VALUE=DURATION:PT0S",
        ";X-OTHER=x:PT0S",
        ";VALUE=DATE-TIME:20261202T100000Z",
    ] {
        assert_eq!(decode(trigger), None, "{trigger}");
    }
}

#[test]
fn requires_a_single_valid_matching_anchor_on_the_master_task() {
    let due = Property::new("DUE", "20261202").param("VALUE", "DATE");
    let mut only_due = Component::new("VTODO").push(due.clone());
    only_due.components.push(alarm(":PT0S"));
    assert!(read(&only_due).next().is_none());
    for mut parent in [
        Component::new("VEVENT").push(due.clone()),
        Component::new("VTODO"),
        todo().push(due),
        todo().push(Property::new("RECURRENCE-ID", "20261201T100000Z")),
        todo().push(Property::new("DURATION", "PT1H")),
        Component::new("VTODO").push(Property::new("DUE", "20260230").param("VALUE", "DATE")),
        Component::new("VTODO").push(Property::new("DUE", "20261202T101099")),
        Component::new("VTODO").push(Property::new("DUE", "20261202T101000Z").param("TZID", "UTC")),
        Component::new("VTODO")
            .push(Property::new("DUE", "20261202T101000").param("TZID", "Missing/Unknown")),
    ] {
        parent.components.push(alarm(";RELATED=END:PT0S"));
        assert!(read(&parent).next().is_none());
    }
}

#[test]
fn malformed_or_extended_alarms_are_not_claimed_or_rewritten() {
    let original = print(&alarm(";RELATED=END:PT0S"));
    let mut parent = todo();
    for replacement in [
        "",
        "ACTION:AUDIO\r\n",
        "ACTION:EMAIL\r\n",
        "ACTION:DISPLAY;X=1\r\n",
        "ACTION;X-FLAG=1:DISPLAY\r\n",
        "ACTION:DISPLAY\r\nACTION:DISPLAY\r\n",
        "ACTION:DISPLAY\r\nX-KEEP:untouched\r\n",
        "ACTION:DISPLAY\r\nACKNOWLEDGED:20261202T100000Z\r\n",
        "ACTION:DISPLAY\r\nDURATION:PT10M\r\nREPEAT:3\r\n",
        "ACTION:DISPLAY\r\nBEGIN:X-EXTRA\r\nEND:X-EXTRA\r\n",
    ] {
        parent
            .components
            .push(parse(&original.replace("ACTION:DISPLAY\r\n", replacement)).expect("opaque"));
    }
    for replacement in [
        "",
        "DESCRIPTION:",
        "DESCRIPTION;X-OTHER=Y:Reminder",
        r"DESCRIPTION:bad\escape",
        "DESCRIPTION:bad;separator",
        "DESCRIPTION:control\u{1}",
    ] {
        parent
            .components
            .push(parse(&original.replace("DESCRIPTION:Reminder", replacement)).expect("opaque"));
    }
    let before = print(&parent);
    assert_eq!(read(&parent).count(), 0);
    assert_eq!(print(&parent), before);
}

#[test]
fn preserves_matching_duplicates_custom_descriptions_and_folding() {
    let raw = "BEGIN:VALARM\r\ntrigger;related=end:-PT60S\r\nACTION:display\r\nDESCRIPTION:My custom\r\n text\r\nEND:VALARM\r\n";
    let mut parent = todo();
    parent.components.push(parse(raw).expect("custom alarm"));
    parent.components.push(alarm(";RELATED=END:-PT1M"));
    assert_eq!(read(&parent).count(), 2);
}

#[test]
fn only_direct_display_children_are_mapped_and_the_parent_stays_intact() {
    let mut parent = Component::new("VTODO")
        .push(Property::new("DTSTART", "20261204T093000"))
        .push(Property::new("DUE", "20261204T100000"));
    let mut nested = Component::new("X-EXTERNAL");
    nested.components.push(alarm(";RELATED=END:PT0S"));
    let mut start = alarm(":PT0S");
    start.properties[2] = Property::new("DESCRIPTION", r"Read\, check\; finish\nTomorrow");
    parent.components.extend([
        nested,
        alarm(":-PT15M"),
        start,
        alarm(";RELATED=END:-PT1M"),
        alarm(";RELATED=END:-PT5M"),
    ]);
    let before = print(&parent);
    let reminders: Vec<_> = read(&parent).map(|(_, reminder)| reminder).collect();
    assert_eq!(
        reminders,
        [AtStart, BeforeDue { minutes: 1 }, BeforeDue { minutes: 5 }]
    );
    assert_eq!(print(&parent), before);
}
#[test]
fn only_inspect_the_expected_unambiguous_master() {
    let mut task = todo().push(Property::new("UID", "task"));
    task.components.push(alarm(";RELATED=END:PT0S"));
    let mut calendar = Component::new("VCALENDAR");
    calendar.components.push(task.clone());
    assert_eq!(display_reminders(&print(&calendar), "task"), [AtDue]);
    assert!(display_reminders(&print(&calendar), "other").is_empty());
    assert!(display_reminders("invalid", "task").is_empty());
    assert!(display_reminders(&print(&task), "task").is_empty());
    calendar.components.push(task);
    assert!(display_reminders(&print(&calendar), "task").is_empty());
    calendar.components.pop();
    calendar.components[0]
        .properties
        .push(Property::new("UID", "task"));
    assert!(display_reminders(&print(&calendar), "task").is_empty());
}
