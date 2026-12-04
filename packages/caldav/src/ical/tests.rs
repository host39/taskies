use jiff::civil::{date, time};

use crate::fixtures::{FIXTURES, RADICALE};
use crate::ical::{
    Component, Property, When, escape, parse, print, split_list, unescape, vtimezone, zone,
};

#[test]
fn fixtures_print_back_byte_for_byte() {
    for fixture in FIXTURES {
        let calendar = parse(fixture).expect("parses");
        assert_eq!(print(&calendar), fixture);
    }
}

#[test]
fn reads_nested_components() {
    let calendar = parse(RADICALE).expect("parses");
    let names: Vec<&str> = calendar
        .components
        .iter()
        .map(|child| child.name.as_str())
        .collect();
    assert_eq!(names, ["VTIMEZONE", "VTODO"]);
    let todo = &calendar.components[1];
    assert_eq!(todo.components[0].name, "VALARM");
    assert_eq!(
        todo.components[0].text("TRIGGER").as_deref(),
        Some("-PT15M")
    );
}

#[test]
fn unfolds_lines_and_keeps_quoted_parameters() {
    let calendar = parse(RADICALE).expect("parses");
    let attendee = calendar.components[1]
        .property("ATTENDEE")
        .expect("attendee");
    assert_eq!(attendee.value, "mailto:jane@example.com");
    assert_eq!(attendee.get("cn"), Some("Doe, Jane"));
    assert_eq!(attendee.get("ROLE"), Some("REQ-PARTICIPANT"));
}

#[test]
fn accepts_lf_line_ends_tabs_and_a_byte_order_mark() {
    let text = "\u{feff}BEGIN:VCALENDAR\nBEGIN:VTODO\nSUMMARY:Long\n\t title\n\nEND:VTODO\nEND:VCALENDAR\n";
    let calendar = parse(text).expect("parses");
    assert_eq!(
        calendar.components[0].text("SUMMARY").as_deref(),
        Some("Long title")
    );
    // Printing normalizes line ends to CRLF and keeps the fold.
    assert_eq!(
        print(&calendar),
        "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nSUMMARY:Long\r\n\t title\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
    );
}

#[test]
fn rejects_data_without_a_calendar_or_with_a_missing_end() {
    assert!(parse("SUMMARY:nothing").is_err());
    assert!(parse("BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\n").is_err());
    assert!(parse("END:VTODO\r\n").is_err());
}

#[test]
fn folds_at_75_octets_without_splitting_characters() {
    let value = "Zürich café 🌱 ".repeat(20);
    let calendar = Component::new("VCALENDAR").push(Property::new("SUMMARY", escape(&value)));
    let printed = print(&calendar);
    for line in printed.split("\r\n") {
        assert!(line.len() <= 75, "{} octets: {line}", line.len());
    }
    let back = parse(&printed).expect("parses");
    assert_eq!(back.text("SUMMARY").as_deref(), Some(value.as_str()));
}

#[test]
fn folds_a_line_of_exactly_75_octets_once() {
    let value = "x".repeat(75 - "SUMMARY:".len());
    let calendar = Component::new("VCALENDAR").push(Property::new("SUMMARY", value.clone()));
    let printed = print(&calendar);
    assert!(printed.contains(&format!("SUMMARY:{value}\r\nEND")));
    let longer = Component::new("VCALENDAR").push(Property::new("SUMMARY", format!("{value}y")));
    assert!(print(&longer).contains(&format!("SUMMARY:{value}\r\n y\r\n")));
}

#[test]
fn escapes_and_unescapes_text() {
    let text = "a,b;c\\d\nline";
    assert_eq!(escape(text), r"a\,b\;c\\d\nline");
    assert_eq!(unescape(&escape(text)), text);
    assert_eq!(unescape("A\\Nb\\:c"), "A\nb:c");
    assert_eq!(escape("one\r\ntwo"), "one\\ntwo");
}

#[test]
fn splits_lists_on_unescaped_commas() {
    assert_eq!(
        split_list("Work,Home\\, garden,,Errands"),
        ["Work", "Home, garden", "Errands"]
    );
    assert!(split_list("").is_empty());
}

#[test]
fn quotes_and_encodes_parameters_when_printing() {
    let property = Property::new("ATTENDEE", "mailto:a@example.com").param("CN", "Doe, \"Jane\"");
    let printed = print(&Component::new("X").push(property));
    assert!(printed.contains("ATTENDEE;CN=\"Doe, ^'Jane^'\":mailto:a@example.com"));
    let back = parse(&printed).expect("parses");
    assert_eq!(back.properties[0].get("CN"), Some("Doe, \"Jane\""));
}

#[test]
fn reads_each_kind_of_date() {
    let read = |line: &str| {
        let calendar =
            parse(&format!("BEGIN:VCALENDAR\r\n{line}\r\nEND:VCALENDAR\r\n")).expect("parses");
        When::read(&calendar.properties[0])
    };
    let at = date(2026, 12, 4).at(9, 30, 0, 0);
    assert_eq!(
        read("DUE;VALUE=DATE:20261204"),
        Some(When::Date(date(2026, 12, 4)))
    );
    assert_eq!(read("DUE:20261204"), Some(When::Date(date(2026, 12, 4))));
    assert_eq!(read("DUE:20261204T093000"), Some(When::Floating(at)));
    assert_eq!(read("DUE:20261204T093000Z"), Some(When::Utc(at)));
    assert_eq!(
        read("DUE;TZID=Europe/Berlin:20261204T093000"),
        Some(When::Zoned(at, "Europe/Berlin".to_owned()))
    );
    assert_eq!(read("DUE:2026-12-04"), None);
    assert_eq!(read("DUE:20261304T093000"), None);
}

#[test]
fn shows_times_in_the_user_zone() {
    let berlin = zone("Europe/Berlin").expect("zone");
    let at = date(2026, 12, 4).at(9, 0, 0, 0);
    let zoned = When::Zoned(at, "America/New_York".to_owned());
    assert_eq!(
        zoned.local(Some(&berlin)),
        (date(2026, 12, 4), Some(time(15, 0, 0, 0)))
    );
    assert_eq!(
        zoned.local(None),
        (date(2026, 12, 4), Some(time(9, 0, 0, 0)))
    );
    let utc = When::Utc(date(2026, 7, 1).at(23, 30, 0, 0));
    assert_eq!(
        utc.local(Some(&berlin)),
        (date(2026, 7, 2), Some(time(1, 30, 0, 0)))
    );
    // An unknown TZID is read as a floating time.
    let custom = When::Zoned(at, "W. Europe Standard Time".to_owned());
    assert_eq!(
        custom.local(Some(&berlin)),
        (date(2026, 12, 4), Some(time(9, 0, 0, 0)))
    );
}

#[test]
fn finds_zones_behind_prefixes() {
    assert!(zone("/mozilla.org/20050126_1/Europe/Berlin").is_some());
    assert!(zone("Europe/Berlin").is_some());
    assert!(zone("Mars/Olympus").is_none());
    assert!(zone("").is_none());
}

#[test]
fn makes_a_vtimezone_with_each_change() {
    let berlin = zone("Europe/Berlin").expect("zone");
    let component = vtimezone("Europe/Berlin", &berlin, date(2026, 12, 4).at(9, 0, 0, 0));
    let printed = print(&component);
    assert!(printed.contains("TZID:Europe/Berlin\r\n"));
    assert!(printed.contains("BEGIN:DAYLIGHT\r\nDTSTART:20270328T020000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200\r\nTZNAME:CEST\r\n"));
    assert!(printed.contains(
        "BEGIN:STANDARD\r\nDTSTART:20261025T030000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\n"
    ));
    let observances = component.components.len();
    assert!(
        (12..=14).contains(&observances),
        "{observances} observances"
    );

    let kolkata = zone("Asia/Kolkata").expect("zone");
    let fixed = vtimezone("Asia/Kolkata", &kolkata, date(2026, 12, 4).at(9, 0, 0, 0));
    assert_eq!(fixed.components.len(), 1);
    assert!(print(&fixed).contains("TZOFFSETFROM:+0530\r\nTZOFFSETTO:+0530\r\n"));
}
