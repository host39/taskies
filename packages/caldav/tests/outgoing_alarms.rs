//! Exercise the same mapping used by the sync planner and conditional retries.

use taskies_caldav::mapping::display_reminders;
use taskies_caldav::{Mapping, read, write};
use taskies_domain::{Reminder, ReminderMode};

const BEFORE: Reminder = Reminder::BeforeDue { minutes: 15 };
const TIMED: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:desk\r\nSUMMARY:Pick up\r\nDTSTART:20261215T090000Z\r\nDUE:20261215T120000Z\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
const FOREIGN: &str =
    "begin:VALARM\nACTION:AUDIO\nTRIGGER:-PT15M\nX-KEEP;P=a:folded\n\tvalue\nend:VALARM\n";

fn edits(reminders: &[Reminder]) -> Mapping {
    Mapping {
        reminder_edits: [("desk".to_owned(), reminders.to_vec())].into(),
        ..Mapping::default()
    }
}

#[test]
fn fresh_timed_reminders_survive_another_client_read() {
    let mapping = Mapping::default();
    let mut task = read(TIMED, &mapping, None).expect("task").task;
    task.reminders = vec![
        Reminder::AtStart,
        BEFORE,
        Reminder::AtDue,
        Reminder::Overdue,
    ];
    task.reminder_mode = ReminderMode::FiveTimes;
    let sent = write(None, &task, &mapping).expect("new task");
    assert_eq!(sent.matches("BEGIN:VALARM").count(), 3);
    assert!(sent.contains("TRIGGER;RELATED=START:PT0S"));
    assert!(sent.contains("TRIGGER;RELATED=END:-PT15M"));
    assert!(sent.contains("TRIGGER;RELATED=END:PT0S"));
    assert_eq!(display_reminders(&sent, "desk"), &task.reminders[..3]);
    assert!(
        read(&sent, &mapping, None)
            .expect("remote")
            .task
            .reminders
            .is_empty()
    );
    assert_eq!(write(Some(&sent), &task, &mapping).expect("again"), sent);
}

#[test]
fn only_explicit_edits_touch_owned_alarms_and_keep_other_bytes() {
    let base = format!(
        "\u{feff}{}",
        TIMED
            .replace("\r\n", "\n")
            .replace("END:VTODO", &format!("\n{FOREIGN}END:VTODO"))
            .replace("BEGIN:VTODO", &format!("BEGIN:VTODO\nUID:desk\nRECURRENCE-ID:20261216T090000Z\nSUMMARY:Café\n{FOREIGN}END:VTODO\nBEGIN:VTODO"))
    );
    let mut task = read(&base, &Mapping::default(), None).expect("task").task;
    task.reminders = vec![Reminder::AtDue, BEFORE];
    assert_eq!(
        write(Some(&base), &task, &Mapping::default()).expect("legacy"),
        base
    );
    let change = edits(&[BEFORE]);
    let added = write(Some(&base), &task, &change).expect("edit");
    assert!(added.contains(FOREIGN));
    assert_eq!(display_reminders(&added, "desk"), [BEFORE]);
    assert_eq!(write(Some(&added), &task, &change).expect("retry"), added);
    task.reminders.clear();
    assert_eq!(
        write(Some(&added), &task, &Mapping::default()).expect("other device"),
        added
    );
    assert_eq!(write(Some(&added), &task, &change).expect("remove"), base);
    for changed in [
        added.replace("ACTION:DISPLAY", "ACTION:DISPLAY\r\nX-OTHER:keep"),
        added.replace("Taskies reminder", "Changed elsewhere"),
        added.replace("-PT15M", "-PT30M"),
    ] {
        assert_eq!(
            write(Some(&changed), &task, &change).expect("preserve"),
            changed
        );
    }
}

#[test]
fn no_duplicate_foreign_trigger_or_nonportable_alarm() {
    let matching = TIMED.replace("END:VTODO", "BEGIN:VALARM\r\nTRIGGER;RELATED=END:-PT15M\r\nACTION:DISPLAY\r\nDESCRIPTION:Other app\r\nEND:VALARM\r\nEND:VTODO");
    let mut task = read(&matching, &Mapping::default(), None)
        .expect("task")
        .task;
    task.reminders = vec![BEFORE];
    assert_eq!(
        write(Some(&matching), &task, &edits(&[BEFORE])).expect("matches"),
        matching
    );
    task.reminders.clear();
    assert_eq!(
        write(Some(&matching), &task, &edits(&[BEFORE])).expect("theirs"),
        matching
    );
    task.due.as_mut().expect("due").time = None;
    task.start = None;
    task.reminders = vec![
        Reminder::AtDue,
        BEFORE,
        Reminder::AtStart,
        Reminder::Overdue,
    ];
    assert!(
        !write(None, &task, &Mapping::default())
            .expect("all-day")
            .contains("VALARM")
    );
}

#[test]
fn an_all_day_due_date_retires_only_the_local_timed_alarm() {
    let source = TIMED.replace("END:VTODO", &format!("{FOREIGN}END:VTODO"));
    let mut task = read(&source, &Mapping::default(), None).expect("task").task;
    task.reminders = vec![Reminder::AtStart, BEFORE];
    let added = write(Some(&source), &task, &edits(&task.reminders)).expect("timed");
    task.due.as_mut().expect("due").time = None;
    let all_day = write(Some(&added), &task, &Mapping::default()).expect("all-day");
    assert!(all_day.contains("X-TASKIES-REMINDER:START"));
    assert!(!all_day.contains("X-TASKIES-REMINDER:BEFORE-15"));
    assert!(all_day.contains("X-KEEP;P=a:folded"));
}
