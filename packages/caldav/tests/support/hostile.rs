//! Hostile input: CalDAV servers are not trusted, so every parser takes mangled iCalendar and
//! WebDAV bodies (seeded mutations of real fixtures, so a failure repeats) without panicking,
//! and a task survives a write and read back through every fixture.

use taskies_domain::{NewTask, Task};

use crate::dav::parse as multistatus;
use crate::fixtures::FIXTURES;
use crate::ical::parse;
use crate::mapping::{Mapping, read, write};

const NOW: i64 = 1_796_376_600_000;

const MULTISTATUS: &str = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">
  <d:response>
    <d:href>/cal/work/a.ics</d:href>
    <d:propstat>
      <d:prop><d:getetag>"1"</d:getetag><a:calendar-color>#0082C9FF</a:calendar-color><cal:calendar-data>BEGIN:VCALENDAR
END:VCALENDAR</cal:calendar-data></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:sync-token>token-1</d:sync-token>
</d:multistatus>"#;

fn mapping() -> Mapping {
    Mapping {
        project_id: "work".to_owned(),
        zone: Some("Europe/Berlin".to_owned()),
        labels: Vec::new(),
        now: NOW,
        ..Mapping::default()
    }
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

/// A small deterministic generator (a linear congruential one).
struct Seeded(u64);

impl Seeded {
    fn below(&mut self, bound: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        usize::try_from(self.0 >> 33).unwrap_or(0) % bound.max(1)
    }
}

/// One random edit: cut, repeat, or drop a span, insert awkward text, or fold a line.
fn mutate(text: &str, random: &mut Seeded) -> String {
    let chars: Vec<char> = text.chars().collect();
    let at = random.below(chars.len() + 1);
    let end = (at + random.below(40)).min(chars.len());
    let (head, tail) = (&chars[..at], &chars[end..]);
    let middle: String = chars[at..end].iter().collect();
    let insert = [
        "\r\n ",
        "\r\n\t",
        ";",
        ":",
        "=",
        "\\",
        "\"",
        "\u{0}",
        "\u{feff}",
        "é",
        "🎉",
        "\r\nBEGIN:VTODO\r\n",
        "\r\nEND:VCALENDAR\r\n",
        "\r\nRRULE:FREQ=SECONDLY;INTERVAL=0;COUNT=99999999999\r\n",
        "\r\nDTSTART;TZID=Nowhere/Zone:99991399T256161\r\n",
        "\r\nDUE;VALUE=DATE:00000000\r\n",
        "<",
        "&amp;",
        "&#0;",
        "]]>",
    ];
    let piece = insert[random.below(insert.len())];
    let mut out: String = head.iter().collect();
    match random.below(4) {
        0 => {}
        1 => {
            out.push_str(&middle);
            out.push_str(&middle);
        }
        2 => out.push_str(piece),
        _ => {
            out.push_str(piece);
            out.push_str(&middle);
        }
    }
    out.extend(tail);
    out
}

#[test]
fn mangled_calendars_never_panic() {
    let local = task("Local copy");
    for (index, fixture) in FIXTURES.iter().enumerate() {
        let mut random = Seeded(index as u64 + 1);
        let mut text = (*fixture).to_owned();
        for round in 0..400 {
            text = if round % 50 == 0 {
                (*fixture).to_owned()
            } else {
                mutate(&text, &mut random)
            };
            let _ = parse(&text);
            let _ = read(&text, &mapping(), Some(&local));
            let _ = read(&text, &mapping(), None);
            if let Ok(written) = write(Some(&text), &local, &mapping()) {
                // Whatever we write, we can read again.
                read(&written, &mapping(), Some(&local)).expect("our own output reads");
            }
        }
    }
}

#[test]
fn mangled_multistatus_bodies_never_panic() {
    let mut random = Seeded(7);
    let mut text = MULTISTATUS.to_owned();
    for round in 0..600 {
        text = if round % 60 == 0 {
            MULTISTATUS.to_owned()
        } else {
            mutate(&text, &mut random)
        };
        let _ = multistatus(&text);
    }
}

#[test]
fn deep_and_long_input_is_handled() {
    let deep = "BEGIN:VCALENDAR\r\n".to_owned()
        + &"BEGIN:VTODO\r\n".repeat(5_000)
        + &"END:VTODO\r\n".repeat(5_000)
        + "END:VCALENDAR\r\n";
    let _ = parse(&deep);
    let _ = read(&deep, &mapping(), None);
    let long = format!(
        "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:a\r\nSUMMARY:{}\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
        "x".repeat(1_000_000)
    );
    let _ = read(&long, &mapping(), None);
    let folded = format!(
        "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:a\r\nSUMMARY:a{}\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
        "\r\n b".repeat(50_000)
    );
    let _ = read(&folded, &mapping(), None);
    let nested = "<a>".repeat(10_000) + &"</a>".repeat(10_000);
    let _ = multistatus(&nested);
}

#[test]
fn titles_survive_every_fixture() {
    for title in [
        "Plain",
        "Comma, semicolon; colon: done",
        "Back\\slash",
        "Line\nbreak",
        "Ünïcödé 🎉",
    ] {
        let local = task(title);
        for fixture in FIXTURES {
            let Ok(written) = write(Some(fixture), &local, &mapping()) else {
                continue;
            };
            let remote = read(&written, &mapping(), Some(&local)).expect("reads");
            assert_eq!(remote.task.title, title, "{fixture}");
        }
        let written = write(None, &local, &mapping()).expect("new resource");
        let remote = read(&written, &mapping(), None).expect("reads");
        assert_eq!(remote.task.title, title);
    }
}

#[test]
fn an_invalid_calendar_colour_does_not_hide_the_collection() {
    for invalid in ["#88café", "#e3b4ü1", "#1234🌱", "#AZ1122", "#123"] {
        let xml = MULTISTATUS.replace("#0082C9FF", invalid);
        let parsed = multistatus(&xml).expect("valid multistatus");
        assert_eq!(parsed.responses.len(), 1);
        assert!(parsed.responses[0].color.is_none());
    }
    let valid = multistatus(MULTISTATUS).expect("valid multistatus");
    assert_eq!(valid.responses[0].color.as_deref(), Some("#0082C9"));
}
