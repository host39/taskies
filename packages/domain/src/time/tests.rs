use super::*;
use jiff::civil::{date, time};

use crate::calendar::Range;
use crate::filter::fixtures::{Data, friday, label, project, task};
use crate::filter::{Sort, SortKey, parse, print, run, select};
use crate::model::Task;

const MIN: i64 = 60_000;
const HOUR: i64 = 60 * MIN;
/// 2026-12-04T00:00:00Z.
const DAY0: i64 = 1_796_342_400_000;

fn entry(id: &str, task_id: &str, start: i64, end: Option<i64>) -> TimeEntry {
    TimeEntry {
        id: id.to_owned(),
        task_id: task_id.to_owned(),
        started_at: start,
        ended_at: end,
        paused_at: None,
        paused_ms: 0,
        note: String::new(),
        created_at: start,
        updated_at: start,
    }
}

fn child(id: &str, parent: &str) -> Task {
    let mut task = task(id, "inbox");
    task.parent_id = Some(parent.to_owned());
    task
}

fn labelled(id: &str, project_id: &str, labels: &[&str]) -> Task {
    let mut task = task(id, project_id);
    task.labels = labels.iter().map(|label| (*label).to_owned()).collect();
    task
}

// Timers

#[test]
fn starts_a_timer_that_runs_from_its_stored_start() {
    let changed = start(&[], "a", "e1".to_owned(), DAY0, false).expect("starts");
    assert_eq!(changed.len(), 1);
    let timer = &changed[0];
    assert!(timer.is_running() && !timer.is_paused());
    assert_eq!(timer.started_at, DAY0);
    // Elapsed time comes from the clock, so it is right after a restart too.
    assert_eq!(timer.duration(DAY0 + 90 * MIN), 90 * MIN);
}

#[test]
fn starting_a_timer_stops_the_running_one() {
    let running = entry("e1", "a", DAY0, None);
    let changed = start(&[running], "b", "e2".to_owned(), DAY0 + HOUR, false).expect("starts");
    assert_eq!(changed.len(), 2);
    assert_eq!(changed[0].id, "e1");
    assert_eq!(changed[0].ended_at, Some(DAY0 + HOUR));
    assert_eq!(changed[1].task_id, "b");
    assert!(changed[1].is_running());
}

#[test]
fn parallel_timers_keep_the_others_running() {
    let running = entry("e1", "a", DAY0, None);
    let changed = start(&[running], "b", "e2".to_owned(), DAY0 + HOUR, true).expect("starts");
    assert_eq!(changed.len(), 1);
    assert_eq!(changed[0].id, "e2");
}

#[test]
fn starting_a_running_task_changes_nothing() {
    let running = entry("e1", "a", DAY0, None);
    let changed = start(&[running], "a", "e2".to_owned(), DAY0 + HOUR, false).expect("ok");
    assert!(changed.is_empty());
}

#[test]
fn starting_a_paused_task_resumes_it() {
    let mut paused = entry("e1", "a", DAY0, None);
    paused.paused_at = Some(DAY0 + 10 * MIN);
    let changed = start(&[paused], "a", "e2".to_owned(), DAY0 + 30 * MIN, false).expect("ok");
    assert_eq!(changed.len(), 1);
    assert_eq!(changed[0].id, "e1");
    assert_eq!(changed[0].paused_ms, 20 * MIN);
    assert!(!changed[0].is_paused());
}

#[test]
fn start_needs_a_task() {
    assert!(start(&[], " ", "e1".to_owned(), DAY0, false).is_err());
}

#[test]
fn pause_and_resume_leave_out_the_paused_time() {
    let timer = entry("e1", "a", DAY0, None);
    let paused = pause(&timer, DAY0 + 10 * MIN).expect("pauses");
    assert!(paused.is_paused());
    // Paused: the time stands still.
    assert_eq!(paused.duration(DAY0 + 10 * MIN), 10 * MIN);
    assert_eq!(paused.duration(DAY0 + 50 * MIN), 10 * MIN);
    let resumed = resume(&[paused], "e1", DAY0 + 40 * MIN, false).expect("resumes");
    let resumed = &resumed[0];
    assert_eq!(resumed.paused_ms, 30 * MIN);
    assert_eq!(resumed.duration(DAY0 + 60 * MIN), 30 * MIN);
    // A second pause adds to the first.
    let again = pause(resumed, DAY0 + 70 * MIN).expect("pauses");
    let again = resume(&[again], "e1", DAY0 + 75 * MIN, false).expect("resumes");
    assert_eq!(again[0].paused_ms, 35 * MIN);
    let stopped = stop(&again[0], DAY0 + 95 * MIN).expect("stops");
    assert_eq!(stopped.duration(DAY0 + 999 * MIN), 60 * MIN);
}

#[test]
fn stopping_a_paused_timer_counts_the_pause_as_paused() {
    let timer = entry("e1", "a", DAY0, None);
    let paused = pause(&timer, DAY0 + 20 * MIN).expect("pauses");
    let stopped = stop(&paused, DAY0 + HOUR).expect("stops");
    assert_eq!(stopped.ended_at, Some(DAY0 + HOUR));
    assert_eq!(stopped.paused_at, None);
    assert_eq!(stopped.paused_ms, 40 * MIN);
    assert_eq!(stopped.duration(DAY0 + 5 * HOUR), 20 * MIN);
}

#[test]
fn resuming_stops_other_timers_unless_parallel() {
    let mut paused = entry("e1", "a", DAY0, None);
    paused.paused_at = Some(DAY0 + MIN);
    let other = entry("e2", "b", DAY0 + 2 * MIN, None);
    let entries = vec![paused, other];
    let changed = resume(&entries, "e1", DAY0 + 5 * MIN, false).expect("resumes");
    assert_eq!(changed.len(), 2);
    assert_eq!(changed[0].id, "e2");
    assert!(!changed[0].is_running());
    assert_eq!(changed[1].id, "e1");
    let changed = resume(&entries, "e1", DAY0 + 5 * MIN, true).expect("resumes");
    assert_eq!(changed.len(), 1);
}

#[test]
fn rejects_pausing_resuming_or_stopping_in_the_wrong_state() {
    let done = entry("e1", "a", DAY0, Some(DAY0 + MIN));
    assert!(pause(&done, DAY0 + 2 * MIN).is_err());
    assert!(stop(&done, DAY0 + 2 * MIN).is_err());
    assert!(resume(std::slice::from_ref(&done), "e1", DAY0, false).is_err());
    let running = entry("e2", "a", DAY0, None);
    assert!(resume(std::slice::from_ref(&running), "e2", DAY0, false).is_err());
    let paused = pause(&running, DAY0 + MIN).expect("pauses");
    assert!(pause(&paused, DAY0 + 2 * MIN).is_err());
    assert!(resume(&[], "missing", DAY0, false).is_err());
}

#[test]
fn a_clock_that_went_back_never_gives_negative_time() {
    let timer = entry("e1", "a", DAY0, None);
    assert_eq!(timer.duration(DAY0 - HOUR), 0);
    let stopped = stop(&timer, DAY0 - HOUR).expect("stops");
    assert_eq!(stopped.ended_at, Some(DAY0));
    assert_eq!(stopped.duration(DAY0), 0);
}

// Manual entries

#[test]
fn adds_an_entry_with_an_end_or_a_duration() {
    let now = DAY0 + 10 * HOUR;
    let by_end = NewEntry {
        task_id: "a".to_owned(),
        started_at: DAY0 + HOUR,
        ended_at: Some(DAY0 + 2 * HOUR),
        note: "  call  ".to_owned(),
        ..NewEntry::default()
    }
    .create("e1".to_owned(), now)
    .expect("valid");
    assert_eq!(by_end.duration(now), HOUR);
    assert_eq!(by_end.note, "call");
    let by_minutes = NewEntry {
        task_id: "a".to_owned(),
        started_at: DAY0 + HOUR,
        minutes: Some(45),
        ..NewEntry::default()
    }
    .create("e2".to_owned(), now)
    .expect("valid");
    assert_eq!(by_minutes.ended_at, Some(DAY0 + HOUR + 45 * MIN));
}

#[test]
fn rejects_entries_that_make_no_sense() {
    let now = DAY0 + 10 * HOUR;
    let make = |ended_at: Option<i64>, minutes: Option<u32>| {
        NewEntry {
            task_id: "a".to_owned(),
            started_at: DAY0 + HOUR,
            ended_at,
            minutes,
            ..NewEntry::default()
        }
        .create("e".to_owned(), now)
    };
    // End before start, or no time at all.
    assert!(make(Some(DAY0), None).is_err());
    assert!(make(Some(DAY0 + HOUR), None).is_err());
    assert!(make(None, Some(0)).is_err());
    // Neither, or both.
    assert!(make(None, None).is_err());
    assert!(make(Some(DAY0 + 2 * HOUR), Some(5)).is_err());
    // In the future.
    assert!(make(Some(now + HOUR), None).is_err());
    // Longer than a day.
    let long = NewEntry {
        task_id: "a".to_owned(),
        started_at: DAY0 - 2 * HOUR,
        minutes: Some(25 * 60),
        ..NewEntry::default()
    }
    .create("e".to_owned(), DAY0 + 30 * HOUR);
    assert!(long.is_err());
    // A note that is too long.
    let noisy = NewEntry {
        task_id: "a".to_owned(),
        started_at: DAY0,
        minutes: Some(5),
        note: "x".repeat(MAX_NOTE + 1),
        ..NewEntry::default()
    }
    .create("e".to_owned(), now);
    assert!(noisy.is_err());
}

#[test]
fn editing_the_times_clears_the_pause() {
    let mut done = entry("e1", "a", DAY0, Some(DAY0 + HOUR));
    done.paused_ms = 20 * MIN;
    let now = DAY0 + 5 * HOUR;
    done.apply(
        EntryPatch {
            ended_at: Some(DAY0 + 2 * HOUR),
            ..EntryPatch::default()
        },
        now,
    )
    .expect("valid");
    assert_eq!(done.duration(now), 2 * HOUR);
    assert_eq!(done.updated_at, now);
    done.apply(
        EntryPatch {
            minutes: Some(30),
            ..EntryPatch::default()
        },
        now,
    )
    .expect("valid");
    assert_eq!(done.ended_at, Some(DAY0 + 30 * MIN));
}

#[test]
fn a_bad_edit_changes_nothing() {
    let mut done = entry("e1", "a", DAY0, Some(DAY0 + HOUR));
    let before = done.clone();
    let result = done.apply(
        EntryPatch {
            started_at: Some(DAY0 + 2 * HOUR),
            note: Some("new".to_owned()),
            ..EntryPatch::default()
        },
        DAY0 + 5 * HOUR,
    );
    assert!(result.is_err());
    assert_eq!(done, before);
}

#[test]
fn a_running_entry_keeps_running_unless_given_an_end() {
    let mut running = entry("e1", "a", DAY0, None);
    let now = DAY0 + HOUR;
    running
        .apply(
            EntryPatch {
                started_at: Some(DAY0 - 30 * MIN),
                note: Some("focus".to_owned()),
                ..EntryPatch::default()
            },
            now,
        )
        .expect("valid");
    assert!(running.is_running());
    assert_eq!(running.duration(now), 90 * MIN);
    assert!(
        running
            .clone()
            .apply(
                EntryPatch {
                    started_at: Some(now + MIN),
                    ..EntryPatch::default()
                },
                now,
            )
            .is_err()
    );
    running
        .apply(
            EntryPatch {
                ended_at: Some(now),
                ..EntryPatch::default()
            },
            now,
        )
        .expect("valid");
    assert!(!running.is_running());
}

#[test]
fn editing_only_the_note_keeps_the_pause() {
    let mut done = entry("e1", "a", DAY0, Some(DAY0 + HOUR));
    done.paused_ms = 20 * MIN;
    done.apply(
        EntryPatch {
            note: Some("x".to_owned()),
            ..EntryPatch::default()
        },
        DAY0 + 2 * HOUR,
    )
    .expect("valid");
    assert_eq!(done.paused_ms, 20 * MIN);
}

// Durations

#[test]
fn reads_durations_as_people_type_them() {
    for (text, minutes) in [
        ("90", 90),
        ("1:30", 90),
        ("0:05", 5),
        ("1h", 60),
        ("1h 30m", 90),
        ("1h30m", 90),
        ("1h30", 90),
        ("45m", 45),
        ("45 min", 45),
        ("2 hours", 120),
        ("1.5h", 90),
        ("1 hour 15 minutes", 75),
        (" 25 MINS ", 25),
    ] {
        assert_eq!(parse_duration(text), Ok(minutes), "{text}");
    }
    for text in [
        "", "abc", "1:5", "1:75", "h", "30m 1h", "1h 2h", "0", "0m", "1d", "-5", "1001h",
    ] {
        assert!(parse_duration(text).is_err(), "{text}");
    }
}

// Totals

#[test]
fn subtasks_roll_up_into_their_parents() {
    let tasks = vec![
        task("parent", "inbox"),
        child("child", "parent"),
        child("grandchild", "child"),
        task("other", "inbox"),
    ];
    let entries = vec![
        entry("e1", "parent", DAY0, Some(DAY0 + 10 * MIN)),
        entry("e2", "child", DAY0, Some(DAY0 + 20 * MIN)),
        entry("e3", "grandchild", DAY0, Some(DAY0 + 30 * MIN)),
        entry("e4", "grandchild", DAY0 + HOUR, None),
        entry("orphan", "deleted", DAY0, Some(DAY0 + HOUR)),
    ];
    let now = DAY0 + HOUR + 5 * MIN;
    let totals = totals(&tasks, &entries, now);
    assert_eq!(
        totals["grandchild"],
        Total {
            own: 35 * MIN,
            total: 35 * MIN
        }
    );
    assert_eq!(totals["child"].own, 20 * MIN);
    assert_eq!(totals["child"].total, 55 * MIN);
    assert_eq!(totals["parent"].own, 10 * MIN);
    assert_eq!(totals["parent"].total, 65 * MIN);
    assert!(!totals.contains_key("other"));
    assert!(!totals.contains_key("deleted"));
}

#[test]
fn a_parent_cycle_does_not_loop() {
    let mut a = task("a", "inbox");
    a.parent_id = Some("b".to_owned());
    let b = child("b", "a");
    let entries = vec![entry("e1", "a", DAY0, Some(DAY0 + MIN))];
    let totals = totals(&[a, b], &entries, DAY0);
    assert_eq!(totals["a"].total, MIN);
    assert_eq!(totals["b"].total, MIN);
}

// Reports

fn range(from: Date, to: Date) -> Range {
    Range { from, to }
}

use jiff::civil::Date;

#[test]
fn periods_cover_a_day_a_week_or_a_month() {
    let day = date(2026, 12, 4);
    assert_eq!(period(Period::Day, day, Weekday::Monday), range(day, day));
    assert_eq!(
        period(Period::Week, day, Weekday::Monday),
        range(date(2026, 11, 30), date(2026, 12, 6))
    );
    assert_eq!(
        period(Period::Week, day, Weekday::Sunday),
        range(date(2026, 11, 29), date(2026, 12, 5))
    );
    assert_eq!(
        period(Period::Month, day, Weekday::Monday),
        range(date(2026, 12, 1), date(2026, 12, 31))
    );
}

use jiff::civil::Weekday;

fn report_data() -> (Vec<Task>, Vec<TimeEntry>) {
    let tasks = vec![
        labelled("write", "work", &["l-home", "l-errand"]),
        labelled("call", "home", &[]),
        labelled("sub", "work", &["l-home"]),
    ];
    let entries = vec![
        // Thursday 2026-12-03, 23:00 to Friday 01:00 UTC: an hour on each day.
        entry("e1", "write", DAY0 - HOUR, Some(DAY0 + HOUR)),
        entry(
            "e2",
            "call",
            DAY0 + 9 * HOUR,
            Some(DAY0 + 9 * HOUR + 30 * MIN),
        ),
        entry(
            "e3",
            "sub",
            DAY0 + 10 * HOUR,
            Some(DAY0 + 10 * HOUR + 15 * MIN),
        ),
        // Before the range.
        entry(
            "old",
            "call",
            DAY0 - 10 * 24 * HOUR,
            Some(DAY0 - 10 * 24 * HOUR + HOUR),
        ),
    ];
    (tasks, entries)
}

#[test]
fn summarizes_a_range_by_task_and_splits_entries_at_midnight() {
    let (tasks, entries) = report_data();
    let report = summary(
        &tasks,
        &entries,
        range(date(2026, 12, 3), date(2026, 12, 4)),
        By::Task,
        0,
        DAY0 + 20 * HOUR,
    )
    .expect("valid");
    assert_eq!(report.days, vec![HOUR, HOUR + 45 * MIN]);
    assert_eq!(report.total, 2 * HOUR + 45 * MIN);
    let keys: Vec<(&str, i64)> = report
        .rows
        .iter()
        .map(|row| (row.key.as_str(), row.total))
        .collect();
    assert_eq!(
        keys,
        vec![("write", 2 * HOUR), ("call", 30 * MIN), ("sub", 15 * MIN)]
    );
    assert_eq!(report.rows[0].days, vec![HOUR, HOUR]);
}

#[test]
fn the_offset_moves_entries_to_the_local_day() {
    let (tasks, entries) = report_data();
    // UTC+02:00: the first entry runs 01:00 to 03:00 on Friday.
    let report = summary(
        &tasks,
        &entries,
        range(date(2026, 12, 4), date(2026, 12, 4)),
        By::Task,
        120,
        DAY0 + 20 * HOUR,
    )
    .expect("valid");
    assert_eq!(report.rows[0].key, "write");
    assert_eq!(report.rows[0].total, 2 * HOUR);
}

#[test]
fn summarizes_by_project_and_by_label() {
    let (tasks, entries) = report_data();
    let friday = range(date(2026, 12, 4), date(2026, 12, 4));
    let now = DAY0 + 20 * HOUR;
    let by_project = summary(&tasks, &entries, friday, By::Project, 0, now).expect("valid");
    let rows: Vec<(&str, i64)> = by_project
        .rows
        .iter()
        .map(|row| (row.key.as_str(), row.total))
        .collect();
    assert_eq!(rows, vec![("work", HOUR + 15 * MIN), ("home", 30 * MIN)]);
    let by_label = summary(&tasks, &entries, friday, By::Label, 0, now).expect("valid");
    let rows: Vec<(&str, i64)> = by_label
        .rows
        .iter()
        .map(|row| (row.key.as_str(), row.total))
        .collect();
    // Both labels of "write" count its hour; "call" has none.
    assert_eq!(
        rows,
        vec![
            ("l-home", HOUR + 15 * MIN),
            ("l-errand", HOUR),
            ("", 30 * MIN)
        ]
    );
    assert_eq!(by_label.total, HOUR + 45 * MIN);
}

#[test]
fn paused_time_shrinks_the_report_and_running_timers_count_to_now() {
    let tasks = vec![task("a", "inbox")];
    let mut paused = entry("e1", "a", DAY0 + HOUR, Some(DAY0 + 3 * HOUR));
    paused.paused_ms = HOUR;
    let running = entry("e2", "a", DAY0 + 10 * HOUR, None);
    let report = summary(
        &tasks,
        &[paused, running],
        range(date(2026, 12, 4), date(2026, 12, 4)),
        By::Task,
        0,
        DAY0 + 10 * HOUR + 20 * MIN,
    )
    .expect("valid");
    assert_eq!(report.total, HOUR + 20 * MIN);
}

#[test]
fn a_report_range_must_be_sane() {
    let tasks: Vec<Task> = Vec::new();
    let backwards = range(date(2026, 12, 4), date(2026, 12, 3));
    assert!(summary(&tasks, &[], backwards, By::Task, 0, DAY0).is_err());
    let huge = range(date(2025, 1, 1), date(2026, 12, 31));
    assert!(summary(&tasks, &[], huge, By::Task, 0, DAY0).is_err());
}

// CSV

#[test]
fn exports_entries_as_rfc_4180_csv() {
    let mut write = labelled("write", "work", &["l-home", "l-errand"]);
    write.title = "Write \"report\", draft".to_owned();
    let formula = labelled("formula", "home", &[]);
    let mut formula = formula;
    formula.title = "=SUM(A1)".to_owned();
    let tasks = vec![write, formula];
    let projects = vec![
        project("work", "Work", None, 0.0),
        project("home", "Home", None, 1.0),
    ];
    let labels = vec![
        label("l-home", "home", 0.0),
        label("l-errand", "errand", 1.0),
    ];
    let mut first = entry(
        "e1",
        "write",
        DAY0 + 9 * HOUR,
        Some(DAY0 + 10 * HOUR + 30 * MIN),
    );
    first.note = "line one\nline two".to_owned();
    let second = entry("e2", "formula", DAY0 + 11 * HOUR, None);
    let text = csv(
        &tasks,
        &projects,
        &labels,
        &[second, first],
        range(date(2026, 12, 4), date(2026, 12, 4)),
        60,
        DAY0 + 11 * HOUR + 20 * MIN,
    )
    .expect("valid");
    let expected = "Date,Start,End,Duration,Hours,Task,Project,Labels,Note\r\n\
        2026-12-04,2026-12-04 10:00,2026-12-04 11:30,1:30:00,1.50,\"Write \"\"report\"\", draft\",Work,home; errand,\"line one\nline two\"\r\n\
        2026-12-04,2026-12-04 12:00,,0:20:00,0.33,'=SUM(A1),Home,,\r\n";
    assert_eq!(text, expected);
}

#[test]
fn local_times_follow_the_offset() {
    assert_eq!(local(DAY0, -300), date(2026, 12, 3).at(19, 0, 0, 0));
    assert_eq!(local(DAY0, 0).time(), time(0, 0, 0, 0));
}

// Filters

fn timed() -> (Data, Vec<TimeEntry>) {
    let mut estimated = task("estimated", "inbox");
    estimated.estimate_minutes = Some(60);
    let mut quick = task("quick", "inbox");
    quick.estimate_minutes = Some(10);
    let data = Data::new(vec![
        task("parent", "inbox"),
        child("kid", "parent"),
        estimated,
        quick,
        task("idle", "inbox"),
    ]);
    let entries = vec![
        entry("e1", "kid", DAY0, Some(DAY0 + 90 * MIN)),
        entry("e2", "estimated", DAY0, Some(DAY0 + 30 * MIN)),
        entry("e3", "quick", DAY0, Some(DAY0 + 20 * MIN)),
    ];
    (data, entries)
}

fn pick(query: &str) -> Vec<String> {
    let (data, entries) = timed();
    let context = data
        .context(friday())
        .with_time(&data.tasks, &entries, DAY0 + 12 * HOUR);
    let filters = parse(query).unwrap_or_else(|error| panic!("{query}: {error:?}"));
    select(&filters, &data.tasks, &context).remove(0)
}

#[test]
fn filters_by_time_spent_and_estimate() {
    assert_eq!(pick("spent over: 1h"), ["parent", "kid"]);
    assert_eq!(pick("spent under: 25m"), ["quick", "idle"]);
    assert_eq!(pick("estimate over: 30m"), ["estimated"]);
    assert_eq!(pick("estimate under: 30m"), ["quick"]);
    assert_eq!(pick("has estimate"), ["estimated", "quick"]);
    assert_eq!(pick("no estimate"), ["parent", "kid", "idle"]);
    assert_eq!(pick("over estimate"), ["quick"]);
}

#[test]
fn prints_time_filters_back() {
    for query in [
        "spent over: 1h 30m",
        "spent under: 45m",
        "estimate over: 2h",
        "estimate under: 15m",
        "has estimate & !over estimate",
        "no estimate",
    ] {
        let filters = parse(query).expect("parses");
        assert_eq!(print(&filters), query);
    }
    assert!(parse("spent over:").is_err());
    assert!(parse("spent over: soon").is_err());
}

#[test]
fn sorts_by_time_spent_and_estimate() {
    let (data, entries) = timed();
    let context = data
        .context(friday())
        .with_time(&data.tasks, &entries, DAY0 + 12 * HOUR);
    let order = |sort: Sort| -> Vec<String> {
        let groups = run(
            &[crate::filter::Filter::All],
            &data.tasks,
            &context,
            &[sort],
            crate::filter::GroupBy::None,
        );
        groups[0]
            .iter()
            .flat_map(|group| group.ids.clone())
            .collect()
    };
    assert_eq!(
        order(Sort::descending(SortKey::Spent)),
        ["kid", "parent", "estimated", "quick", "idle"]
    );
    assert_eq!(
        order(Sort::ascending(SortKey::Estimate)),
        ["quick", "estimated", "idle", "kid", "parent"]
    );
}

// Checks on whole entries (sync pushes)

#[test]
fn check_accepts_timer_and_manual_entries() {
    assert_eq!(entry("e1", "t1", DAY0, None).check(), Ok(()));
    assert_eq!(entry("e1", "t1", DAY0, Some(DAY0)).check(), Ok(()));
    // Timers have no length limit.
    assert_eq!(
        entry("e1", "t1", DAY0, Some(DAY0 + 48 * HOUR)).check(),
        Ok(())
    );
    let mut paused = entry("e1", "t1", DAY0, None);
    paused.paused_at = Some(DAY0 + MIN);
    paused.paused_ms = MIN;
    assert_eq!(paused.check(), Ok(()));
}

#[test]
fn check_refuses_entries_no_command_makes() {
    let field = |entry: TimeEntry| match entry.check() {
        Err(DomainError::Invalid { field, .. }) => field,
        Ok(()) => "",
    };
    assert_eq!(field(entry("e1", " ", DAY0, None)), "taskId");
    assert_eq!(field(entry("e1", "t1", DAY0, Some(DAY0 - 1))), "endedAt");
    let mut noted = entry("e1", "t1", DAY0, None);
    noted.note = "x".repeat(MAX_NOTE + 1);
    assert_eq!(field(noted), "note");
    let mut early = entry("e1", "t1", DAY0, None);
    early.paused_at = Some(DAY0 - 1);
    assert_eq!(field(early), "pausedAt");
    let mut stopped = entry("e1", "t1", DAY0, Some(DAY0 + MIN));
    stopped.paused_at = Some(DAY0);
    assert_eq!(field(stopped), "pausedAt");
    let mut negative = entry("e1", "t1", DAY0, None);
    negative.paused_ms = -1;
    assert_eq!(field(negative), "pausedMs");
}
