use jiff::civil::{DateTime, date, time};

use super::*;
use crate::NewTask;
use crate::model::{Due, Reminder, ReminderMode, Task};

fn task(id: &str, due: Option<Due>, reminders: Vec<Reminder>) -> Task {
    let mut task = NewTask {
        project_id: "inbox".to_owned(),
        title: id.to_owned(),
        due,
        ..NewTask::default()
    }
    .create(id.to_owned(), 1)
    .expect("valid");
    task.reminders = reminders;
    task
}

fn at(d: i8, h: i8, m: i8) -> DateTime {
    date(2026, 12, d).at(h, m, 0, 0)
}

fn ids(alarms: &[Alarm]) -> Vec<(&str, DateTime, Reason)> {
    alarms
        .iter()
        .map(|alarm| (alarm.task_id.as_str(), alarm.at, alarm.reason))
        .collect()
}

#[test]
fn rings_at_due_time_and_at_the_reminder_time_for_all_day_tasks() {
    let timed = task(
        "timed",
        Some(Due::at(date(2026, 12, 10), time(14, 30, 0, 0))),
        vec![Reminder::AtDue],
    );
    let all_day = task(
        "day",
        Some(Due::day(date(2026, 12, 10))),
        vec![Reminder::AtDue],
    );
    let alarms = due(
        &[timed, all_day],
        &[],
        at(10, 0, 0),
        at(10, 23, 0),
        &Options::default(),
    );
    assert_eq!(
        ids(&alarms),
        [
            ("day", at(10, 9, 0), Reason::Due),
            ("timed", at(10, 14, 30), Reason::Due),
        ]
    );
}

#[test]
fn the_window_is_open_at_the_start_and_closed_at_the_end() {
    let one = task(
        "one",
        Some(Due::at(date(2026, 12, 10), time(9, 0, 0, 0))),
        vec![Reminder::AtDue],
    );
    let options = Options::default();
    assert!(
        due(
            std::slice::from_ref(&one),
            &[],
            at(10, 9, 0),
            at(10, 10, 0),
            &options
        )
        .is_empty()
    );
    assert_eq!(
        due(&[one], &[], at(10, 8, 0), at(10, 9, 0), &options).len(),
        1
    );
}

#[test]
fn rings_before_due_and_at_start() {
    let mut one = task(
        "one",
        Some(Due::at(date(2026, 12, 10), time(12, 0, 0, 0))),
        vec![Reminder::BeforeDue { minutes: 90 }, Reminder::AtStart],
    );
    one.start = Some(Due::day(date(2026, 12, 8)));
    let options = Options {
        time: time(8, 0, 0, 0),
        ..Options::default()
    };
    let start = due(
        std::slice::from_ref(&one),
        &[],
        at(8, 0, 0),
        at(8, 12, 0),
        &options,
    );
    assert_eq!(ids(&start), [("one", at(8, 8, 0), Reason::Start)]);
    let before = due(&[one], &[], at(10, 0, 0), at(10, 11, 0), &options);
    assert_eq!(
        ids(&before),
        [("one", at(10, 10, 30), Reason::BeforeDue { minutes: 90 })]
    );
}

#[test]
fn rings_daily_while_overdue_and_once_after_a_long_gap() {
    let late = task(
        "late",
        Some(Due::at(date(2026, 12, 10), time(18, 0, 0, 0))),
        vec![Reminder::AtDue, Reminder::Overdue],
    );
    let options = Options::default();
    // Not on the due day itself, even after the due time.
    assert_eq!(
        ids(&due(
            std::slice::from_ref(&late),
            &[],
            at(10, 17, 0),
            at(10, 23, 0),
            &options
        )),
        [("late", at(10, 18, 0), Reason::Due)]
    );
    assert_eq!(
        ids(&due(
            std::slice::from_ref(&late),
            &[],
            at(10, 23, 0),
            at(11, 9, 30),
            &options
        )),
        [("late", at(11, 9, 0), Reason::Overdue)]
    );
    // A week closed: one alarm, the latest.
    assert_eq!(
        ids(&due(
            std::slice::from_ref(&late),
            &[],
            at(10, 0, 0),
            at(17, 12, 0),
            &options
        )),
        [("late", at(17, 9, 0), Reason::Overdue)]
    );
    assert_eq!(
        next(&[late], &[], at(11, 9, 0), 7, &options),
        Some(at(12, 9, 0))
    );
}

#[test]
fn completed_tasks_and_tasks_without_dates_stay_quiet() {
    let mut done = task(
        "done",
        Some(Due::day(date(2026, 12, 10))),
        vec![Reminder::AtDue],
    );
    done.completed_at = Some(5);
    let undated = task("undated", None, vec![Reminder::AtDue, Reminder::Overdue]);
    let options = Options::default();
    assert!(
        due(
            &[done, undated.clone()],
            &[],
            at(1, 0, 0),
            at(31, 0, 0),
            &options
        )
        .is_empty()
    );
    assert_eq!(next(&[undated], &[], at(1, 0, 0), 30, &options), None);
}

#[test]
fn a_snooze_rings_once_and_quiets_the_task_until_then() {
    let one = task(
        "one",
        Some(Due::at(date(2026, 12, 10), time(9, 0, 0, 0))),
        vec![Reminder::AtDue],
    );
    let snoozed = snooze("one", at(10, 9, 0), 15).expect("in range");
    assert_eq!(snoozed.until, at(10, 9, 15));
    let options = Options::default();
    let snoozes = [snoozed];
    assert!(
        due(
            std::slice::from_ref(&one),
            &snoozes,
            at(10, 8, 59),
            at(10, 9, 10),
            &options
        )
        .is_empty()
    );
    assert_eq!(
        ids(&due(
            std::slice::from_ref(&one),
            &snoozes,
            at(10, 9, 10),
            at(10, 9, 20),
            &options
        )),
        [("one", at(10, 9, 15), Reason::Snooze)]
    );
    assert_eq!(
        next(&[one], &snoozes, at(10, 9, 0), 1, &options),
        Some(at(10, 9, 15))
    );
}

#[test]
fn carries_the_ring_mode() {
    let mut loud = task(
        "loud",
        Some(Due::day(date(2026, 12, 10))),
        vec![Reminder::AtDue],
    );
    loud.reminder_mode = ReminderMode::Nonstop;
    let alarms = due(
        &[loud],
        &[],
        at(10, 0, 0),
        at(10, 10, 0),
        &Options::default(),
    );
    assert_eq!(alarms[0].mode, ReminderMode::Nonstop);
}

#[test]
fn options_default_to_nine_in_the_morning() {
    let options: Options = serde_json::from_str("{}").expect("valid");
    assert_eq!(options.time, DEFAULT_TIME);
    let custom: Options = serde_json::from_str(r#"{"time":"07:30:00"}"#).expect("valid");
    assert_eq!(custom.time, time(7, 30, 0, 0));
}

#[test]
fn lists_every_upcoming_alarm_for_scheduling_ahead() {
    let late = task(
        "late",
        Some(Due::at(date(2026, 12, 1), time(18, 0, 0, 0))),
        vec![Reminder::AtDue, Reminder::Overdue],
    );
    let soon = task(
        "soon",
        Some(Due::at(date(2026, 12, 11), time(12, 0, 0, 0))),
        vec![Reminder::BeforeDue { minutes: 60 }, Reminder::AtDue],
    );
    let options = Options::default();
    let alarms = upcoming(
        &[late, soon],
        &[],
        at(10, 12, 0),
        at(12, 12, 0),
        &options,
        10,
    );
    assert_eq!(
        ids(&alarms),
        [
            ("late", at(11, 9, 0), Reason::Overdue),
            ("soon", at(11, 11, 0), Reason::BeforeDue { minutes: 60 }),
            ("soon", at(11, 12, 0), Reason::Due),
            ("late", at(12, 9, 0), Reason::Overdue),
        ]
    );
}

#[test]
fn upcoming_respects_snoozes_and_the_limit() {
    let one = task(
        "one",
        Some(Due::at(date(2026, 12, 10), time(9, 0, 0, 0))),
        vec![Reminder::AtDue, Reminder::Overdue],
    );
    let snoozes = [Snooze {
        task_id: "one".to_owned(),
        until: at(11, 10, 0),
    }];
    let options = Options::default();
    let alarms = upcoming(
        std::slice::from_ref(&one),
        &snoozes,
        at(10, 8, 0),
        at(12, 23, 0),
        &options,
        10,
    );
    assert_eq!(
        ids(&alarms),
        [
            ("one", at(11, 10, 0), Reason::Snooze),
            ("one", at(12, 9, 0), Reason::Overdue),
        ]
    );
    assert_eq!(
        upcoming(&[one], &[], at(10, 8, 0), at(31, 23, 0), &options, 3).len(),
        3
    );
}

#[test]
fn first_rings_show_in_the_editor() {
    let options = Options::default();
    let due = Due {
        date: date(2026, 12, 4),
        time: Some(time(17, 0, 0, 0)),
    };
    let start = Due::day(date(2026, 12, 3));
    let first = |reminder: Reminder| first(&reminder, Some(&start), Some(&due), &options);
    assert_eq!(first(Reminder::AtStart), Some(at(3, 9, 0)));
    assert_eq!(first(Reminder::AtDue), Some(at(4, 17, 0)));
    assert_eq!(
        first(Reminder::BeforeDue { minutes: 90 }),
        Some(at(4, 15, 30))
    );
    assert_eq!(first(Reminder::Overdue), Some(at(5, 9, 0)));
    assert_eq!(
        crate::reminders::first(&Reminder::AtDue, Some(&start), None, &options),
        None
    );
    assert_eq!(
        crate::reminders::first(&Reminder::AtStart, None, Some(&due), &options),
        None
    );
}

#[path = "../../tests/reminders/quiet.rs"]
mod quiet;
