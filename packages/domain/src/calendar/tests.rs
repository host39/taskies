use super::*;
use jiff::civil::{date, time};

use crate::commands::NewTask;
use crate::model::Recurrence;

fn task(id: &str, due: Option<Due>) -> Task {
    NewTask {
        project_id: "inbox".to_owned(),
        title: id.to_owned(),
        due,
        ..NewTask::default()
    }
    .create(id.to_owned(), 1)
    .expect("valid")
}

fn recurring(id: &str, rule: &str, due: Due) -> Task {
    let mut task = task(id, Some(due));
    task.recurrence = Some(Recurrence::new(rule, false).expect("valid rule"));
    task
}

fn day(y: i16, m: i8, d: i8) -> Due {
    Due::day(date(y, m, d))
}

const TODAY: Date = date(2026, 12, 4);

fn ids(days: &[Day], on: Date) -> Vec<(String, bool)> {
    days.iter()
        .find(|day| day.date == on)
        .map(|day| {
            day.entries
                .iter()
                .map(|entry| (entry.id.clone(), entry.projected))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn lists_every_day_of_the_range_with_its_tasks() {
    let tasks = vec![
        task("a", Some(day(2026, 12, 4))),
        task("b", Some(day(2026, 12, 6))),
        task("undated", None),
        task("outside", Some(day(2026, 12, 20))),
    ];
    let days = days(
        &tasks,
        date(2026, 12, 1),
        date(2026, 12, 7),
        TODAY,
        &Options::default(),
    )
    .expect("valid range");
    assert_eq!(days.len(), 7);
    assert_eq!(days[0].date, date(2026, 12, 1));
    assert_eq!(days[6].date, date(2026, 12, 7));
    assert_eq!(ids(&days, date(2026, 12, 4)), vec![("a".to_owned(), false)]);
    assert_eq!(ids(&days, date(2026, 12, 6)), vec![("b".to_owned(), false)]);
    let total: usize = days.iter().map(|day| day.entries.len()).sum();
    assert_eq!(total, 2);
}

#[test]
fn recurring_task_shows_on_every_date_and_only_the_due_date_is_real() {
    let tasks = vec![recurring(
        "water",
        "FREQ=WEEKLY;BYDAY=MO,TH",
        day(2026, 12, 7),
    )];
    let days = days(
        &tasks,
        date(2026, 12, 1),
        date(2026, 12, 20),
        TODAY,
        &Options::default(),
    )
    .expect("valid range");
    let shown: Vec<(Date, bool)> = days
        .iter()
        .flat_map(|day| {
            day.entries
                .iter()
                .map(|entry| (entry.date, entry.projected))
        })
        .collect();
    assert_eq!(
        shown,
        vec![
            (date(2026, 12, 7), false),
            (date(2026, 12, 10), true),
            (date(2026, 12, 14), true),
            (date(2026, 12, 17), true),
        ]
    );
}

#[test]
fn overdue_recurring_task_shows_once_then_from_today() {
    let tasks = vec![recurring("daily", "FREQ=DAILY", day(2026, 12, 1))];
    let days = days(
        &tasks,
        date(2026, 11, 30),
        date(2026, 12, 6),
        TODAY,
        &Options::default(),
    )
    .expect("valid range");
    let shown: Vec<(Date, bool, bool)> = days
        .iter()
        .flat_map(|day| {
            day.entries
                .iter()
                .map(|entry| (entry.date, entry.projected, entry.overdue))
        })
        .collect();
    assert_eq!(
        shown,
        vec![
            (date(2026, 12, 1), false, true),
            (date(2026, 12, 4), true, false),
            (date(2026, 12, 5), true, false),
            (date(2026, 12, 6), true, false),
        ]
    );
}

#[test]
fn flags_overdue_and_completed() {
    let mut done = task("done", Some(day(2026, 12, 2)));
    done.complete(5);
    let tasks = vec![task("late", Some(day(2026, 12, 2))), done];
    let hidden = days(
        &tasks,
        date(2026, 12, 2),
        date(2026, 12, 2),
        TODAY,
        &Options::default(),
    )
    .expect("valid range");
    assert_eq!(hidden[0].entries.len(), 1);
    assert!(hidden[0].entries[0].overdue);
    let shown = days(
        &tasks,
        date(2026, 12, 2),
        date(2026, 12, 2),
        TODAY,
        &Options {
            completed: true,
            ..Options::default()
        },
    )
    .expect("valid range");
    let done = shown[0]
        .entries
        .iter()
        .find(|entry| entry.id == "done")
        .expect("shown");
    assert!(done.completed);
    assert!(!done.overdue);
}

#[test]
fn filters_by_project_label_and_priority() {
    let mut work = task("work", Some(day(2026, 12, 4)));
    work.project_id = "work".to_owned();
    work.labels = vec!["errand".to_owned()];
    work.priority = 1;
    let mut home = task("home", Some(day(2026, 12, 4)));
    home.priority = 3;
    let tasks = vec![work, home];
    let run = |options: Options| {
        ids(
            &days(&tasks, TODAY, TODAY, TODAY, &options).expect("valid range"),
            TODAY,
        )
        .into_iter()
        .map(|(id, _)| id)
        .collect::<Vec<_>>()
    };
    assert_eq!(run(Options::default()), vec!["work", "home"]);
    assert_eq!(
        run(Options {
            projects: vec!["inbox".to_owned()],
            ..Options::default()
        }),
        vec!["home"]
    );
    assert_eq!(
        run(Options {
            labels: vec!["errand".to_owned()],
            ..Options::default()
        }),
        vec!["work"]
    );
    assert_eq!(
        run(Options {
            priority: Some(2),
            ..Options::default()
        }),
        vec!["work"]
    );
}

#[test]
fn sorts_all_day_first_then_by_time_and_priority() {
    let at = |id: &str, hour: i8, priority: u8| {
        let mut task = task(id, Some(Due::at(TODAY, time(hour, 0, 0, 0))));
        task.priority = priority;
        task
    };
    let mut plain = task("plain", Some(Due::day(TODAY)));
    plain.priority = 4;
    let tasks = vec![
        at("late", 15, 1),
        at("early-low", 9, 4),
        at("early-high", 9, 1),
        plain,
    ];
    let days = days(&tasks, TODAY, TODAY, TODAY, &Options::default()).expect("valid range");
    let order: Vec<&str> = days[0]
        .entries
        .iter()
        .map(|entry| entry.id.as_str())
        .collect();
    assert_eq!(order, vec!["plain", "early-high", "early-low", "late"]);
    assert_eq!(days[0].entries[1].time, Some(time(9, 0, 0, 0)));
}

#[test]
fn rejects_reversed_and_overlong_ranges() {
    let tasks: Vec<Task> = Vec::new();
    let options = Options::default();
    assert!(days(&tasks, TODAY, date(2026, 12, 3), TODAY, &options).is_err());
    assert!(
        counts(
            &tasks,
            date(2026, 1, 1),
            date(2027, 12, 31),
            TODAY,
            &options
        )
        .is_err()
    );
    assert!(
        counts(
            &tasks,
            date(2026, 1, 1),
            date(2026, 12, 31),
            TODAY,
            &options
        )
        .is_ok()
    );
}

#[test]
fn counts_match_days() {
    let tasks = vec![
        task("a", Some(day(2026, 12, 4))),
        task("b", Some(day(2026, 12, 4))),
        recurring("weekly", "FREQ=WEEKLY", day(2026, 12, 5)),
    ];
    let range = year(TODAY);
    let options = Options::default();
    let counts = counts(&tasks, range.from, range.to, TODAY, &options).expect("valid range");
    let days = days(&tasks, range.from, range.to, TODAY, &options).expect("valid range");
    assert_eq!(counts.len(), 365);
    let expected: Vec<u32> = days
        .iter()
        .map(|day| u32::try_from(day.entries.len()).expect("small"))
        .collect();
    assert_eq!(counts, expected);
    // 4 December is day 338 (index 337) of 2026.
    assert_eq!(counts[337], 2);
    assert_eq!(counts[338], 1);
    assert_eq!(counts[345], 1);
}

#[test]
fn year_counts_stay_fast_with_thousands_of_tasks() {
    let tasks: Vec<Task> = (0..5_000)
        .map(|index| {
            let offset = i64::from(index % 365);
            let due = Due::day(date(2026, 1, 1).saturating_add(offset.days()));
            if index % 10 == 0 {
                recurring(&format!("t{index}"), "FREQ=WEEKLY", due)
            } else {
                task(&format!("t{index}"), Some(due))
            }
        })
        .collect();
    let range = year(TODAY);
    let started = std::time::Instant::now();
    let counts =
        counts(&tasks, range.from, range.to, TODAY, &Options::default()).expect("valid range");
    let elapsed = started.elapsed();
    assert_eq!(counts.len(), 365);
    assert!(counts.iter().sum::<u32>() >= 4_500);
    // Generous for unoptimised test builds; a release (WebAssembly) build is far faster.
    assert!(elapsed.as_secs() < 3, "took {elapsed:?}");
}

#[test]
fn week_starts_on_the_given_day() {
    // 4 December 2026 is a Friday.
    assert_eq!(
        week(TODAY, Weekday::Monday),
        Range {
            from: date(2026, 11, 30),
            to: date(2026, 12, 6)
        }
    );
    assert_eq!(
        week(TODAY, Weekday::Sunday),
        Range {
            from: date(2026, 11, 29),
            to: date(2026, 12, 5)
        }
    );
    assert_eq!(
        week(date(2026, 11, 30), Weekday::Monday).from,
        date(2026, 11, 30)
    );
}

#[test]
fn month_grid_is_six_weeks_with_leading_and_trailing_days() {
    let range = month(TODAY, Weekday::Monday);
    assert_eq!(range.from, date(2026, 11, 30));
    assert_eq!(range.to, date(2027, 1, 10));
    assert_eq!(range.from.weekday(), Weekday::Monday);
    // February 2027 starts on a Monday: no leading days.
    assert_eq!(
        month(date(2027, 2, 14), Weekday::Monday).from,
        date(2027, 2, 1)
    );
}

#[test]
fn year_is_the_calendar_year() {
    assert_eq!(
        year(TODAY),
        Range {
            from: date(2026, 1, 1),
            to: date(2026, 12, 31)
        }
    );
}

#[test]
fn reschedule_keeps_the_time_and_moves_the_start() {
    let mut moved = task("a", Some(Due::at(TODAY, time(9, 30, 0, 0))));
    moved.start = Some(day(2026, 12, 2));
    reschedule(&mut moved, date(2026, 12, 10), 9).expect("valid");
    assert_eq!(
        moved.due,
        Some(Due::at(date(2026, 12, 10), time(9, 30, 0, 0)))
    );
    assert_eq!(moved.start, Some(day(2026, 12, 8)));
    assert_eq!(moved.updated_at, 9);

    let mut undated = task("b", None);
    reschedule(&mut undated, TODAY, 9).expect("valid");
    assert_eq!(undated.due, Some(Due::day(TODAY)));
}

#[test]
fn reschedule_keeps_a_recurring_task_recurring() {
    let mut water = recurring("water", "FREQ=WEEKLY", day(2026, 12, 7));
    reschedule(&mut water, date(2026, 12, 8), 9).expect("valid");
    assert_eq!(water.due, Some(day(2026, 12, 8)));
    assert!(water.is_recurring());
}
