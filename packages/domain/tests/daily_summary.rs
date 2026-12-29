use jiff::civil::{Time, date, time};
use taskies_domain::reminders::{Options, QuietHours, SummarySchedule};
use taskies_domain::{Due, NewTask, Task};

fn task(id: &str, due: Option<Due>) -> Task {
    NewTask {
        title: id.into(),
        project_id: "inbox".into(),
        due,
        ..NewTask::default()
    }
    .create(id.into(), 1)
    .expect("valid task")
}

fn schedule(at: Time) -> SummarySchedule {
    SummarySchedule {
        time: Some(at),
        last_delivered: None,
    }
}

#[test]
fn separates_open_tasks_by_date_in_input_order() {
    let day = date(2027, 1, 2);
    let earlier = date(2027, 1, 1);
    let mut done = task("done", Some(Due::day(earlier)));
    done.completed_at = Some(2);
    let tasks = [
        task("timed", Some(Due::at(day, time(6, 0, 0, 0)))),
        task("late", Some(Due::day(earlier))),
        task("all-day", Some(Due::day(day))),
        task("future", Some(Due::day(date(2027, 1, 3)))),
        task("undated", None),
        done,
    ];
    let summary = schedule(time(8, 15, 0, 0))
        .plan(&tasks, day, &Options::default())
        .expect("open tasks");
    assert_eq!(summary.day, day);
    assert_eq!(summary.at, day.at(8, 15, 0, 0));
    assert_eq!(summary.overdue, ["late"]);
    assert_eq!(summary.today, ["timed", "all-day"]);
}

#[test]
fn skips_disabled_and_empty_summaries() {
    let day = date(2027, 1, 2);
    let mut tasks = [task("today", Some(Due::day(day)))];
    let options = Options::default();
    assert!(
        SummarySchedule::default()
            .plan(&tasks, day, &options)
            .is_none()
    );
    tasks[0].completed_at = Some(2);
    let enabled = schedule(time(8, 0, 0, 0));
    assert!(enabled.plan(&tasks, day, &options).is_none());
    tasks[0].completed_at = None;
    assert!(enabled.plan(&tasks, day, &options).is_some());
}

#[test]
fn waits_for_quiet_hours_at_the_start_boundary() {
    let day = date(2027, 3, 14);
    let tasks = [task("today", Some(Due::day(day)))];
    let options = Options {
        quiet_hours: Some(QuietHours {
            start: time(6, 0, 0, 0),
            end: time(8, 30, 0, 0),
        }),
        ..Options::default()
    };
    for hour in [6, 7] {
        let summary = schedule(time(hour, 0, 0, 0))
            .plan(&tasks, day, &options)
            .expect("deferred summary");
        assert_eq!(summary.at, day.at(8, 30, 0, 0));
    }
}

#[test]
fn midnight_deferral_keeps_the_original_delivery_key() {
    let day = date(2026, 12, 31);
    let next = date(2027, 1, 1);
    let tasks = [
        task("earlier", Some(Due::day(date(2026, 12, 30)))),
        task("last", Some(Due::day(day))),
        task("first", Some(Due::day(next))),
    ];
    let options = Options {
        quiet_hours: Some(QuietHours {
            start: time(22, 0, 0, 0),
            end: time(7, 0, 0, 0),
        }),
        ..Options::default()
    };
    let summary = schedule(time(22, 15, 0, 0))
        .plan(&tasks, day, &options)
        .expect("deferred summary");
    assert_eq!(summary.day, day);
    assert_eq!(summary.at, next.at(7, 0, 0, 0));
    assert_eq!(summary.overdue, ["earlier", "last"]);
    assert_eq!(summary.today, ["first"]);

    let changed = SummarySchedule {
        time: Some(time(8, 0, 0, 0)),
        last_delivered: Some(summary.day),
    };
    assert!(changed.plan(&tasks, day, &options).is_none());
    assert!(changed.plan(&tasks, date(2026, 12, 30), &options).is_none());
    assert!(changed.plan(&tasks, next, &options).is_some());
}
