use super::*;
use jiff::civil::{DateTime, date, time};

use crate::commands::{NewTask, TaskPatch};
use crate::tree::{complete, complete_forever};

fn rule(text: &str) -> Recurrence {
    Recurrence::new(text, false).expect("valid rule")
}

fn after_completion(text: &str) -> Recurrence {
    Recurrence::new(text, true).expect("valid rule")
}

fn day(y: i16, m: i8, d: i8) -> Due {
    Due::day(date(y, m, d))
}

fn at(y: i16, m: i8, d: i8, h: i8, min: i8) -> Due {
    Due::at(date(y, m, d), time(h, min, 0, 0))
}

fn noon(due: Due) -> DateTime {
    due.date.at(12, 0, 0, 0)
}

/// The next `n` due dates when the task is completed on each due date.
fn chain(text: &str, start: Due, n: usize) -> Vec<Date> {
    let recurrence = rule(text);
    let mut due = start;
    let mut dates = Vec::new();
    for _ in 0..n {
        due = next(due, &recurrence, noon(due))
            .expect("valid")
            .expect("repeats");
        dates.push(due.date);
    }
    dates
}

fn dates(list: &[(i16, i8, i8)]) -> Vec<Date> {
    list.iter().map(|(y, m, d)| date(*y, *m, *d)).collect()
}

fn task(id: &str, parent: Option<&str>) -> Task {
    NewTask {
        project_id: "inbox".to_owned(),
        parent_id: parent.map(str::to_owned),
        title: id.to_owned(),
        ..NewTask::default()
    }
    .create(id.to_owned(), 1)
    .expect("valid")
}

fn recurring(id: &str, parent: Option<&str>, text: &str, due: Due) -> Task {
    let mut task = task(id, parent);
    task.due = Some(due);
    task.recurrence = Some(rule(text));
    task
}

// Frequencies and intervals (2026-12-04 is a Friday).

#[test]
fn daily_and_every_few_days() {
    assert_eq!(
        chain("FREQ=DAILY", day(2026, 12, 4), 3),
        dates(&[(2026, 12, 5), (2026, 12, 6), (2026, 12, 7)])
    );
    assert_eq!(
        chain("FREQ=DAILY;INTERVAL=3", day(2026, 12, 30), 2),
        dates(&[(2027, 1, 2), (2027, 1, 5)])
    );
}

#[test]
fn weekly_on_the_due_weekday() {
    assert_eq!(
        chain("FREQ=WEEKLY", day(2026, 12, 4), 2),
        dates(&[(2026, 12, 11), (2026, 12, 18)])
    );
    assert_eq!(
        chain("FREQ=WEEKLY;INTERVAL=2", day(2026, 12, 4), 2),
        dates(&[(2026, 12, 18), (2027, 1, 1)])
    );
}

#[test]
fn weekly_on_chosen_weekdays() {
    assert_eq!(
        chain("FREQ=WEEKLY;BYDAY=MO,TH", day(2026, 12, 4), 3),
        dates(&[(2026, 12, 7), (2026, 12, 10), (2026, 12, 14)])
    );
    // Every other week: the rest of this week, then two weeks on.
    assert_eq!(
        chain("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH", day(2026, 12, 7), 3),
        dates(&[(2026, 12, 10), (2026, 12, 21), (2026, 12, 24)])
    );
    // Due on a day the rule does not name: the next named day in a counted week.
    assert_eq!(
        chain("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH", day(2026, 12, 4), 1),
        dates(&[(2026, 12, 14)])
    );
}

#[test]
fn week_start_decides_which_weeks_count() {
    // 2026-12-06 is a Sunday.
    assert_eq!(
        chain(
            "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=SU",
            day(2026, 12, 6),
            2
        ),
        dates(&[(2026, 12, 7), (2026, 12, 20)])
    );
    assert_eq!(
        chain("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO", day(2026, 12, 6), 2),
        dates(&[(2026, 12, 14), (2026, 12, 20)])
    );
}

#[test]
fn monthly_on_the_same_day() {
    assert_eq!(
        chain("FREQ=MONTHLY", day(2026, 11, 15), 3),
        dates(&[(2026, 12, 15), (2027, 1, 15), (2027, 2, 15)])
    );
    assert_eq!(
        chain("FREQ=MONTHLY;INTERVAL=3", day(2026, 12, 15), 2),
        dates(&[(2027, 3, 15), (2027, 6, 15)])
    );
}

#[test]
fn the_31st_moves_to_the_last_day_of_shorter_months() {
    // Without BYMONTHDAY the day follows the last due date.
    assert_eq!(
        chain("FREQ=MONTHLY", day(2027, 1, 31), 2),
        dates(&[(2027, 2, 28), (2027, 3, 28)])
    );
    // With it the series keeps coming back to the 31st.
    assert_eq!(
        chain("FREQ=MONTHLY;BYMONTHDAY=31", day(2027, 1, 31), 3),
        dates(&[(2027, 2, 28), (2027, 3, 31), (2027, 4, 30)])
    );
    assert_eq!(
        chain("FREQ=MONTHLY;BYMONTHDAY=31", day(2028, 1, 31), 1),
        dates(&[(2028, 2, 29)])
    );
}

#[test]
fn monthly_on_the_last_day() {
    assert_eq!(
        chain("FREQ=MONTHLY;BYMONTHDAY=-1", day(2027, 1, 31), 3),
        dates(&[(2027, 2, 28), (2027, 3, 31), (2027, 4, 30)])
    );
}

#[test]
fn monthly_on_the_nth_weekday() {
    // 2026-12-08 is the second Tuesday of December.
    assert_eq!(
        chain("FREQ=MONTHLY;BYDAY=2TU", day(2026, 12, 8), 2),
        dates(&[(2027, 1, 12), (2027, 2, 9)])
    );
    // A month without a fifth Friday is skipped.
    assert_eq!(
        chain("FREQ=MONTHLY;BYDAY=5FR", day(2027, 1, 29), 1),
        dates(&[(2027, 4, 30)])
    );
}

#[test]
fn monthly_on_the_last_weekday() {
    assert_eq!(
        chain("FREQ=MONTHLY;BYDAY=-1FR", day(2026, 12, 25), 2),
        dates(&[(2027, 1, 29), (2027, 2, 26)])
    );
}

#[test]
fn monthly_on_every_weekday_and_on_friday_the_13th() {
    assert_eq!(
        chain("FREQ=MONTHLY;BYDAY=TU", day(2026, 12, 29), 2),
        dates(&[(2027, 1, 5), (2027, 1, 12)])
    );
    assert_eq!(
        chain("FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13", day(2026, 11, 13), 1),
        dates(&[(2027, 8, 13)])
    );
}

#[test]
fn yearly_and_the_leap_day() {
    assert_eq!(
        chain("FREQ=YEARLY", day(2026, 12, 4), 1),
        dates(&[(2027, 12, 4)])
    );
    assert_eq!(
        chain("FREQ=YEARLY", day(2028, 2, 29), 1),
        dates(&[(2029, 2, 28)])
    );
    assert_eq!(
        chain("FREQ=YEARLY;INTERVAL=4", day(2028, 2, 29), 1),
        dates(&[(2032, 2, 29)])
    );
}

#[test]
fn hours_and_minutes_run_by_the_clock() {
    let every_two_hours = rule("FREQ=HOURLY;INTERVAL=2");
    let due = at(2026, 12, 4, 23, 0);
    assert_eq!(
        next(due, &every_two_hours, noon(due)).expect("valid"),
        Some(at(2026, 12, 5, 1, 0))
    );
    let half_hourly = rule("FREQ=MINUTELY;INTERVAL=30");
    let due = at(2026, 12, 4, 9, 45);
    assert_eq!(
        next(due, &half_hourly, noon(due)).expect("valid"),
        Some(at(2026, 12, 4, 10, 15))
    );
    assert!(next(day(2026, 12, 4), &half_hourly, noon(due)).is_err());
}

#[test]
fn due_times_are_kept() {
    let due = at(2026, 12, 4, 9, 30);
    assert_eq!(
        next(due, &rule("FREQ=WEEKLY"), noon(due)).expect("valid"),
        Some(at(2026, 12, 11, 9, 30))
    );
}

// Repeat from the due date or from completion.

#[test]
fn overdue_tasks_do_not_skip_missed_dates() {
    let due = day(2026, 12, 1);
    let late = date(2026, 12, 4).at(18, 0, 0, 0);
    assert_eq!(
        next(due, &rule("FREQ=DAILY"), late).expect("valid"),
        Some(day(2026, 12, 2))
    );
}

#[test]
fn haircut_every_four_weeks_after_completion() {
    let due = day(2027, 1, 1);
    let late = date(2027, 1, 10).at(18, 0, 0, 0);
    let rule_text = "FREQ=WEEKLY;INTERVAL=4";
    assert_eq!(
        next(due, &after_completion(rule_text), late).expect("valid"),
        Some(day(2027, 2, 7))
    );
    assert_eq!(
        next(due, &rule(rule_text), late).expect("valid"),
        Some(day(2027, 1, 29))
    );
}

#[test]
fn after_completion_keeps_the_due_time_of_day() {
    let due = at(2026, 12, 4, 9, 0);
    let late = date(2026, 12, 6).at(20, 15, 0, 0);
    assert_eq!(
        next(due, &after_completion("FREQ=DAILY"), late).expect("valid"),
        Some(at(2026, 12, 7, 9, 0))
    );
    // Early completion counts from the completion too.
    let early = date(2026, 12, 1).at(8, 0, 0, 0);
    assert_eq!(
        next(due, &after_completion("FREQ=DAILY"), early).expect("valid"),
        Some(at(2026, 12, 2, 9, 0))
    );
}

#[test]
fn after_completion_by_the_clock_uses_the_completion_minute() {
    let due = at(2026, 12, 4, 9, 0);
    let done = date(2026, 12, 4).at(14, 37, 22, 0);
    assert_eq!(
        next(due, &after_completion("FREQ=HOURLY"), done).expect("valid"),
        Some(at(2026, 12, 4, 15, 37))
    );
}

#[test]
fn after_completion_on_weekdays_takes_the_next_chosen_day() {
    // 2026-12-09 is a Wednesday.
    let done = date(2026, 12, 9).at(12, 0, 0, 0);
    assert_eq!(
        next(
            day(2026, 12, 7),
            &after_completion("FREQ=WEEKLY;BYDAY=MO,TH"),
            done
        )
        .expect("valid"),
        Some(day(2026, 12, 10))
    );
    assert_eq!(
        next(
            day(2026, 12, 7),
            &after_completion("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH"),
            done
        )
        .expect("valid"),
        Some(day(2026, 12, 17))
    );
}

#[test]
fn after_completion_monthly_uses_the_completion_day() {
    let done = date(2027, 2, 3).at(12, 0, 0, 0);
    assert_eq!(
        next(day(2027, 1, 15), &after_completion("FREQ=MONTHLY"), done).expect("valid"),
        Some(day(2027, 3, 3))
    );
}

// Ending a series.

#[test]
fn count_and_until_end_the_series() {
    let due = day(2026, 12, 4);
    assert_eq!(
        next(due, &rule("FREQ=DAILY;COUNT=1"), noon(due)).expect("valid"),
        None
    );
    let until = rule("FREQ=DAILY;UNTIL=20261205");
    assert_eq!(
        next(due, &until, noon(due)).expect("valid"),
        Some(day(2026, 12, 5))
    );
    assert_eq!(
        next(day(2026, 12, 5), &until, noon(due)).expect("valid"),
        None
    );
    // An UNTIL date includes the whole day for a timed task.
    assert_eq!(
        next(at(2026, 12, 4, 21, 0), &until, noon(due)).expect("valid"),
        Some(at(2026, 12, 5, 21, 0))
    );
    let until_time = rule("FREQ=DAILY;UNTIL=20261205T080000");
    assert_eq!(
        next(at(2026, 12, 4, 9, 0), &until_time, noon(due)).expect("valid"),
        None
    );
}

#[test]
fn monthly_clamp_respects_until() {
    let recurrence = rule("FREQ=MONTHLY;UNTIL=20270227");
    let due = day(2027, 1, 31);
    assert_eq!(next(due, &recurrence, noon(due)).expect("valid"), None);
}

// Completing.

#[test]
fn completing_a_recurring_task_moves_it_and_keeps_it_open() {
    let tasks = vec![recurring("a", None, "FREQ=DAILY", day(2026, 12, 4))];
    let result = complete(&tasks, "a", 50, date(2026, 12, 4).at(9, 0, 0, 0)).expect("valid");
    assert_eq!(result.changed.len(), 1);
    let rolled = &result.changed[0];
    assert_eq!(rolled.completed_at, None);
    assert_eq!(rolled.due, Some(day(2026, 12, 5)));
    assert_eq!(rolled.updated_at, 50);
    assert_eq!(rolled.id, "a");
    assert_eq!(result.rescheduled, Some(day(2026, 12, 5)));
}

#[test]
fn completing_counts_down_and_ends_the_series() {
    let mut tasks = vec![recurring("a", None, "FREQ=DAILY;COUNT=3", day(2026, 12, 4))];
    let local = date(2026, 12, 4).at(9, 0, 0, 0);
    for expected in ["FREQ=DAILY;COUNT=2", "FREQ=DAILY;COUNT=1"] {
        let result = complete(&tasks, "a", 50, local).expect("valid");
        tasks = result.changed;
        assert_eq!(
            tasks[0].recurrence.as_ref().map(|r| r.rule.as_str()),
            Some(expected)
        );
        assert!(tasks[0].completed_at.is_none());
    }
    assert_eq!(tasks[0].due, Some(day(2026, 12, 6)));
    let last = complete(&tasks, "a", 60, local).expect("valid");
    assert_eq!(last.rescheduled, None);
    assert_eq!(last.changed[0].completed_at, Some(60));
    assert_eq!(last.changed[0].due, Some(day(2026, 12, 6)));
}

#[test]
fn completing_past_until_completes_the_task() {
    let tasks = vec![recurring(
        "a",
        None,
        "FREQ=WEEKLY;UNTIL=20261210",
        day(2026, 12, 4),
    )];
    let result = complete(&tasks, "a", 50, date(2026, 12, 4).at(9, 0, 0, 0)).expect("valid");
    assert_eq!(result.rescheduled, None);
    assert_eq!(result.changed[0].completed_at, Some(50));
}

#[test]
fn start_dates_move_with_the_due_date() {
    let mut task = recurring("a", None, "FREQ=WEEKLY", day(2026, 12, 4));
    task.start = Some(day(2026, 12, 1));
    let local = date(2026, 12, 4).at(9, 0, 0, 0);
    let rolled = task.roll(5, local).expect("repeats");
    assert_eq!(rolled.start, Some(day(2026, 12, 8)));
    assert_eq!(rolled.due, Some(day(2026, 12, 11)));

    task.start = task.due;
    assert_eq!(
        task.roll(5, local).expect("repeats").start,
        Some(day(2026, 12, 11))
    );

    let mut timed = recurring("b", None, "FREQ=HOURLY", at(2026, 12, 4, 9, 0));
    timed.start = Some(at(2026, 12, 4, 8, 30));
    let rolled = timed.roll(5, local).expect("repeats");
    assert_eq!(rolled.start, Some(at(2026, 12, 4, 9, 30)));
    assert_eq!(rolled.due, Some(at(2026, 12, 4, 10, 0)));
}

#[test]
fn subtasks_reopen_for_the_next_occurrence() {
    let mut done_child = task("done", Some("parent"));
    done_child.complete(2);
    let tasks = vec![
        recurring("parent", None, "FREQ=WEEKLY", day(2026, 12, 4)),
        done_child,
        recurring("own", Some("parent"), "FREQ=DAILY", day(2026, 12, 4)),
    ];
    let result = complete(&tasks, "parent", 9, date(2026, 12, 4).at(9, 0, 0, 0)).expect("valid");
    let ids: Vec<_> = result.changed.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(ids, ["parent", "done", "own"]);
    assert!(result.changed.iter().all(|t| t.completed_at.is_none()));
    assert_eq!(result.changed[2].due, Some(day(2026, 12, 5)));
}

#[test]
fn a_plain_parent_completes_its_recurring_subtasks() {
    let tasks = vec![
        task("parent", None),
        recurring("child", Some("parent"), "FREQ=DAILY", day(2026, 12, 4)),
    ];
    let result = complete(&tasks, "parent", 9, date(2026, 12, 4).at(9, 0, 0, 0)).expect("valid");
    assert_eq!(result.rescheduled, None);
    assert!(result.changed.iter().all(|t| t.completed_at == Some(9)));
}

#[test]
fn completing_a_recurring_subtask_moves_only_it() {
    let tasks = vec![
        task("parent", None),
        recurring("child", Some("parent"), "FREQ=DAILY", day(2026, 12, 4)),
    ];
    let result = complete(&tasks, "child", 9, date(2026, 12, 4).at(9, 0, 0, 0)).expect("valid");
    assert_eq!(result.changed.len(), 1);
    assert_eq!(result.rescheduled, Some(day(2026, 12, 5)));
}

#[test]
fn complete_forever_stops_the_recurrence() {
    let mut done_child = task("b", Some("a"));
    done_child.complete(2);
    let tasks = vec![
        recurring("a", None, "FREQ=DAILY", day(2026, 12, 4)),
        done_child,
    ];
    let result = complete_forever(&tasks, "a", 9, date(2026, 12, 4).at(9, 0, 0, 0)).expect("valid");
    assert_eq!(result.changed.len(), 1);
    assert_eq!(result.rescheduled, None);
    assert_eq!(result.changed[0].recurrence, None);
    assert_eq!(result.changed[0].due, Some(day(2026, 12, 4)));
    assert!(result.changed.iter().all(|t| t.completed_at == Some(9)));
}

#[test]
fn an_unreadable_rule_completes_normally() {
    let mut broken = task("a", None);
    broken.due = Some(day(2026, 12, 4));
    broken.recurrence = Some(Recurrence {
        rule: "FREQ=FORTNIGHTLY".to_owned(),
        from_completion: false,
    });
    let result = complete(&[broken], "a", 9, date(2026, 12, 4).at(9, 0, 0, 0)).expect("valid");
    assert_eq!(result.changed[0].completed_at, Some(9));
}

// Setting a recurrence.

#[test]
fn setting_a_recurrence_gives_the_task_a_due_date() {
    let mut task = task("a", None);
    task.set_recurrence(
        Some(Recurrence {
            rule: "rrule:freq=weekly;byday=th,mo".to_owned(),
            from_completion: true,
        }),
        date(2026, 12, 4),
        7,
    )
    .expect("valid");
    assert_eq!(task.due, Some(day(2026, 12, 4)));
    assert_eq!(
        task.recurrence,
        Some(Recurrence {
            rule: "FREQ=WEEKLY;BYDAY=MO,TH".to_owned(),
            from_completion: true,
        })
    );
    assert_eq!(task.updated_at, 7);
    task.set_recurrence(None, date(2026, 12, 4), 8)
        .expect("valid");
    assert_eq!(task.recurrence, None);
    assert_eq!(task.due, Some(day(2026, 12, 4)));
}

#[test]
fn timed_repeats_need_a_due_time() {
    let mut task = task("a", None);
    let hourly = Some(rule("FREQ=HOURLY"));
    assert!(
        task.set_recurrence(hourly.clone(), date(2026, 12, 4), 7)
            .is_err()
    );
    assert_eq!(task.recurrence, None);
    task.due = Some(at(2026, 12, 4, 9, 0));
    task.set_recurrence(hourly, date(2026, 12, 4), 7)
        .expect("valid");
    let drop_time: TaskPatch =
        serde_json::from_str(r#"{"due":{"date":"2026-12-04"}}"#).expect("parses");
    assert!(task.apply(drop_time, 8).is_err());
}

#[test]
fn clearing_the_due_date_stops_the_repeats() {
    let mut task = recurring("a", None, "FREQ=DAILY", day(2026, 12, 4));
    let clear: TaskPatch = serde_json::from_str(r#"{"due":null}"#).expect("parses");
    task.apply(clear, 8).expect("valid");
    assert_eq!(task.recurrence, None);
}

#[test]
fn patch_sets_and_clears_the_start_date() {
    let mut task = task("a", None);
    let set: TaskPatch =
        serde_json::from_str(r#"{"start":{"date":"2026-12-01"}}"#).expect("parses");
    task.apply(set, 2).expect("valid");
    assert_eq!(task.start, Some(day(2026, 12, 1)));
    let clear: TaskPatch = serde_json::from_str(r#"{"start":null}"#).expect("parses");
    task.apply(clear, 3).expect("valid");
    assert_eq!(task.start, None);
}

#[test]
fn stored_tasks_without_the_new_fields_still_load() {
    let json = r#"{"id":"t1","projectId":"p","title":"Old","createdAt":1,"updatedAt":1}"#;
    let task: Task = serde_json::from_str(json).expect("parses");
    assert_eq!((task.start, task.recurrence), (None, None));
    let json = serde_json::to_value(rule("FREQ=DAILY")).expect("serializes");
    assert_eq!(
        json,
        serde_json::json!({ "rule": "FREQ=DAILY", "fromCompletion": false })
    );
}

// Parsing and the CalDAV wire form.

#[test]
fn rules_round_trip_in_canonical_form() {
    for (input, canonical) in [
        ("FREQ=DAILY", "FREQ=DAILY"),
        (
            "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,MO",
            "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH",
        ),
        ("FREQ=WEEKLY;INTERVAL=1", "FREQ=WEEKLY"),
        ("FREQ=MONTHLY;BYDAY=+2TU", "FREQ=MONTHLY;BYDAY=2TU"),
        ("FREQ=MONTHLY;BYDAY=-1FR", "FREQ=MONTHLY;BYDAY=-1FR"),
        ("FREQ=MONTHLY;BYMONTHDAY=-1", "FREQ=MONTHLY;BYMONTHDAY=-1"),
        (
            "FREQ=DAILY;UNTIL=20261231;COUNT=-1",
            "FREQ=DAILY;UNTIL=20261231",
        ),
        (
            "FREQ=DAILY;UNTIL=20261231T235959Z",
            "FREQ=DAILY;UNTIL=20261231T235959Z",
        ),
        ("FREQ=WEEKLY;BYDAY=;COUNT=5", "FREQ=WEEKLY;COUNT=5"),
        (
            "FREQ=WEEKLY;WKST=SU;BYDAY=SU,MO",
            "FREQ=WEEKLY;WKST=SU;BYDAY=MO,SU",
        ),
        ("freq=hourly;interval=6", "FREQ=HOURLY;INTERVAL=6"),
    ] {
        let parsed = parse_rrule(input).expect(input);
        assert_eq!(parsed.rule, canonical, "{input}");
        assert!(!parsed.from_completion);
        assert_eq!(to_rrule(&parsed).expect("valid"), canonical);
        assert_eq!(parse_rrule(canonical).expect("valid"), parsed);
    }
}

#[test]
fn legacy_from_completion_is_read_and_never_written() {
    let parsed = parse_rrule("RRULE:FREQ=WEEKLY;INTERVAL=4;FROM=COMPLETION").expect("valid");
    assert_eq!(parsed, after_completion("FREQ=WEEKLY;INTERVAL=4"));
    assert_eq!(to_rrule(&parsed).expect("valid"), "FREQ=WEEKLY;INTERVAL=4");
    let due_date = parse_rrule("FREQ=DAILY;FROM=DUE_DATE").expect("valid");
    assert!(!due_date.from_completion);
}

#[test]
fn unsupported_rules_are_rejected_with_a_reason() {
    for (input, message) in [
        ("", "FREQ is missing"),
        ("INTERVAL=2", "FREQ is missing"),
        ("FREQ=SECONDLY", "seconds is not supported"),
        ("FREQ=FORTNIGHTLY", "not a frequency"),
        ("FREQ=YEARLY;BYMONTH=2", "BYMONTH is not supported"),
        (
            "FREQ=MONTHLY;BYSETPOS=-1;BYDAY=MO",
            "BYSETPOS is not supported",
        ),
        (
            "FREQ=DAILY;COLOR=RED",
            "COLOR is not a recurrence rule part",
        ),
        ("FREQ=DAILY;COUNT=3;UNTIL=20261231", "not both"),
        ("FREQ=DAILY;INTERVAL=0", "INTERVAL must be"),
        ("FREQ=DAILY;COUNT=many", "COUNT must be"),
        ("FREQ=DAILY;UNTIL=2026-12-31", "UNTIL must be"),
        ("FREQ=DAILY;UNTIL=20261331", "UNTIL must be"),
        ("FREQ=WEEKLY;BYDAY=2TU", "only supported in monthly"),
        ("FREQ=WEEKLY;BYMONTHDAY=3", "only supported in monthly"),
        ("FREQ=MONTHLY;BYDAY=6TU", "ordinals run"),
        ("FREQ=MONTHLY;BYDAY=XX", "unknown weekday"),
        ("FREQ=MONTHLY;BYMONTHDAY=32", "BYMONTHDAY values"),
        ("FREQ=DAILY;FREQ=WEEKLY", "more than once"),
        ("FREQ=DAILY;oops", "not a NAME=VALUE part"),
    ] {
        let error = Recurrence::new(input, false).expect_err(input).to_string();
        assert!(error.contains(message), "{input}: {error}");
        assert!(error.starts_with("recurrence: "), "{error}");
    }
}

// Words and presets.

#[test]
fn describes_rules_in_english() {
    let cases = [
        ("FREQ=DAILY", None, false, "Every day"),
        ("FREQ=DAILY;INTERVAL=2", None, false, "Every 2 days"),
        ("FREQ=HOURLY;INTERVAL=6", None, false, "Every 6 hours"),
        ("FREQ=MINUTELY", None, false, "Every minute"),
        ("FREQ=WEEKLY", None, false, "Every week"),
        (
            "FREQ=WEEKLY",
            Some(day(2026, 12, 4)),
            false,
            "Every week on Fri",
        ),
        (
            "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH",
            Some(day(2026, 12, 4)),
            false,
            "Every 2 weeks on Mon, Thu",
        ),
        (
            "FREQ=MONTHLY;BYDAY=2TU",
            Some(day(2026, 12, 8)),
            false,
            "Every month on the second Tuesday",
        ),
        (
            "FREQ=MONTHLY;BYDAY=-1FR",
            None,
            false,
            "Every month on the last Friday",
        ),
        (
            "FREQ=MONTHLY;BYMONTHDAY=-1",
            None,
            false,
            "Every month on the last day",
        ),
        (
            "FREQ=MONTHLY",
            Some(day(2026, 12, 4)),
            false,
            "Every month on day 4",
        ),
        (
            "FREQ=MONTHLY;BYMONTHDAY=31",
            None,
            false,
            "Every month on day 31",
        ),
        (
            "FREQ=YEARLY",
            Some(day(2028, 2, 29)),
            false,
            "Every year on 29 Feb",
        ),
        (
            "FREQ=WEEKLY;INTERVAL=4",
            None,
            true,
            "Every 4 weeks after completion",
        ),
        ("FREQ=DAILY;COUNT=5", None, false, "Every day, 5 times"),
        ("FREQ=DAILY;COUNT=1", None, false, "Every day, once"),
        (
            "FREQ=WEEKLY;UNTIL=20261231",
            None,
            false,
            "Every week until 31 Dec 2026",
        ),
    ];
    for (text, due, from_completion, expected) in cases {
        let recurrence = Recurrence::new(text, from_completion).expect(text);
        assert_eq!(describe(&recurrence, due), expected, "{text}");
    }
}

fn labels(due: Due) -> Vec<String> {
    presets(due)
        .into_iter()
        .map(|preset| preset.label)
        .collect()
}

#[test]
fn presets_follow_the_due_date() {
    assert_eq!(
        labels(day(2026, 12, 4)),
        [
            "Every day",
            "Every week on Fri",
            "Every month on day 4",
            "Every month on the first Friday",
            "Every year on 4 Dec",
        ]
    );
    // The last Thursday and the last day of December.
    assert_eq!(
        labels(day(2026, 12, 31)),
        [
            "Every day",
            "Every week on Thu",
            "Every month on day 31",
            "Every month on the last Thursday",
            "Every month on the last day",
            "Every year on 31 Dec",
        ]
    );
    let rules: Vec<String> = presets(day(2026, 12, 25))
        .into_iter()
        .map(|preset| preset.recurrence.rule)
        .collect();
    assert_eq!(
        rules,
        [
            "FREQ=DAILY",
            "FREQ=WEEKLY",
            "FREQ=MONTHLY",
            "FREQ=MONTHLY;BYDAY=4FR",
            "FREQ=MONTHLY;BYDAY=-1FR",
            "FREQ=YEARLY",
        ]
    );
}

// Calendar occurrences.

#[test]
fn occurrences_project_the_series() {
    let daily = recurring("a", None, "FREQ=DAILY", day(2026, 12, 4));
    assert_eq!(
        occurrences(&daily, date(2026, 12, 1), date(2026, 12, 7)),
        dates(&[(2026, 12, 4), (2026, 12, 5), (2026, 12, 6), (2026, 12, 7)])
    );
    let counted = recurring("b", None, "FREQ=WEEKLY;COUNT=3", day(2026, 12, 4));
    assert_eq!(
        occurrences(&counted, date(2026, 12, 1), date(2027, 3, 1)),
        dates(&[(2026, 12, 4), (2026, 12, 11), (2026, 12, 18)])
    );
    let until = recurring("c", None, "FREQ=MONTHLY;UNTIL=20270215", day(2026, 12, 15));
    assert_eq!(
        occurrences(&until, date(2027, 1, 1), date(2027, 12, 31)),
        dates(&[(2027, 1, 15), (2027, 2, 15)])
    );
    let mut plain = task("d", None);
    plain.due = Some(day(2026, 12, 4));
    assert_eq!(
        occurrences(&plain, date(2026, 12, 1), date(2026, 12, 31)),
        dates(&[(2026, 12, 4)])
    );
    assert!(occurrences(&plain, date(2027, 1, 1), date(2027, 1, 31)).is_empty());
    let mut done = daily.clone();
    done.complete(5);
    assert_eq!(
        occurrences(&done, date(2026, 12, 1), date(2026, 12, 31)),
        dates(&[(2026, 12, 4)])
    );
    assert!(occurrences(&task("e", None), date(2026, 12, 1), date(2026, 12, 31)).is_empty());
}

#[test]
fn occurrences_of_timed_rules_are_per_day_and_capped() {
    let hourly = recurring("a", None, "FREQ=HOURLY;INTERVAL=36", at(2026, 12, 4, 12, 0));
    // 12:00 on the 4th, 00:00 on the 6th, 12:00 on the 7th.
    assert_eq!(
        occurrences(&hourly, date(2026, 12, 1), date(2026, 12, 8)),
        dates(&[(2026, 12, 4), (2026, 12, 6), (2026, 12, 7)])
    );
    let counted = recurring(
        "b",
        None,
        "FREQ=HOURLY;INTERVAL=12;COUNT=3",
        at(2026, 12, 4, 12, 0),
    );
    assert_eq!(
        occurrences(&counted, date(2026, 12, 1), date(2026, 12, 31)),
        dates(&[(2026, 12, 4), (2026, 12, 5)])
    );
    let minutely = recurring("c", None, "FREQ=MINUTELY", at(2026, 12, 4, 12, 0));
    assert_eq!(
        occurrences(&minutely, date(2026, 12, 1), date(2030, 12, 31)).len(),
        MAX_OCCURRENCES
    );
}
