use jiff::civil::{Date, Weekday, date, time};

use crate::board::{Column, Move, Scope, bucket, columns, due, place, prefill};
use crate::filter::fixtures::{label, section, task};
use crate::model::{Columns, Due, Label, Recurrence, Section, Task};

/// Friday.
const TODAY: Date = date(2026, 12, 4);

fn sections() -> Vec<Section> {
    vec![
        section("s-later", "work", "Later", 1.0),
        section("s-next", "work", "Next", 0.0),
    ]
}

fn labels() -> Vec<Label> {
    vec![
        label("l-errand", "errand", 1.0),
        label("l-home", "home", 0.0),
    ]
}

fn scope<'a>(sections: &'a [Section], labels: &'a [Label], today: Date) -> Scope<'a> {
    Scope {
        today,
        week_start: Weekday::Monday,
        sections,
        labels,
    }
}

fn run(tasks: &[Task], by: Columns) -> Vec<Column> {
    let (sections, labels) = (sections(), labels());
    let refs: Vec<&Task> = tasks.iter().collect();
    columns(&refs, by, &scope(&sections, &labels, TODAY))
}

fn layout(columns: &[Column]) -> Vec<(&str, Vec<&str>)> {
    columns
        .iter()
        .map(|column| {
            (
                column.key.as_str(),
                column.ids.iter().map(String::as_str).collect(),
            )
        })
        .collect()
}

fn work(id: &str) -> Task {
    task(id, "work")
}

fn in_section(id: &str, section: &str) -> Task {
    let mut task = work(id);
    task.section_id = Some(section.to_owned());
    task
}

fn on(id: &str, day: Date) -> Task {
    let mut task = work(id);
    task.due = Some(Due::day(day));
    task
}

fn step(id: &str, from: &str, to: &str) -> Move {
    Move {
        id: id.to_owned(),
        from: from.to_owned(),
        to: to.to_owned(),
        order: None,
    }
}

fn moved(tasks: &[Task], by: Columns, step: &Move) -> Vec<Task> {
    let (sections, labels) = (sections(), labels());
    place(tasks, by, step, &scope(&sections, &labels, TODAY), 99).expect("valid")
}

#[test]
fn section_columns_start_with_no_section_and_follow_section_order() {
    let tasks = vec![
        in_section("a", "s-later"),
        work("b"),
        in_section("c", "s-next"),
        in_section("d", "gone"),
    ];
    let board = run(&tasks, Columns::Section);
    assert_eq!(
        layout(&board),
        [
            ("none", vec!["b", "d"]),
            ("s-next", vec!["c"]),
            ("s-later", vec!["a"]),
        ]
    );
    assert_eq!(board[0].title, "No section");
    assert_eq!(board[1].title, "Next");
    assert_eq!(board[0].count, 2);
}

#[test]
fn empty_columns_are_kept() {
    let board = run(&[], Columns::Priority);
    let keys: Vec<&str> = board.iter().map(|column| column.key.as_str()).collect();
    assert_eq!(keys, ["p1", "p2", "p3", "p4"]);
    assert_eq!(board[3].title, "No priority");
    assert!(board.iter().all(|column| column.count == 0));
}

#[test]
fn columns_keep_the_input_order() {
    let mut first = work("z");
    first.priority = 1;
    let mut second = work("a");
    second.priority = 1;
    let board = run(&[first, second], Columns::Priority);
    assert_eq!(board[0].ids, ["z", "a"]);
}

#[test]
fn label_columns_follow_label_order_and_end_with_no_label() {
    let mut both = work("both");
    both.labels = vec![
        "l-errand".to_owned(),
        "l-home".to_owned(),
        "unknown".to_owned(),
    ];
    let mut unknown = work("unknown-only");
    unknown.labels = vec!["unknown".to_owned()];
    let board = run(&[both, unknown, work("bare")], Columns::Label);
    assert_eq!(
        layout(&board),
        [
            ("l-home", vec!["both"]),
            ("l-errand", vec!["both"]),
            ("none", vec!["unknown-only", "bare"]),
        ]
    );
    assert_eq!(board[2].title, "No label");
}

#[test]
fn due_columns_split_by_week() {
    let tasks = vec![
        on("past", date(2026, 12, 1)),
        on("today", TODAY),
        on("sunday", date(2026, 12, 6)),
        on("monday", date(2026, 12, 7)),
        work("undated"),
    ];
    assert_eq!(
        layout(&run(&tasks, Columns::Due)),
        [
            ("overdue", vec!["past"]),
            ("today", vec!["today"]),
            ("this-week", vec!["sunday"]),
            ("later", vec!["monday"]),
            ("no-date", vec!["undated"]),
        ]
    );
}

#[test]
fn the_week_follows_the_week_start() {
    let (sections, labels) = (sections(), labels());
    let mut sunday_weeks = scope(&sections, &labels, TODAY);
    sunday_weeks.week_start = Weekday::Sunday;
    assert_eq!(sunday_weeks.week_end(), date(2026, 12, 5));
    assert_eq!(
        bucket(Some(Due::day(date(2026, 12, 6))), &sunday_weeks),
        "later"
    );
    let monday_weeks = scope(&sections, &labels, TODAY);
    assert_eq!(monday_weeks.week_end(), date(2026, 12, 6));
    // On the week's last day, the week ends today.
    let sunday = scope(&sections, &labels, date(2026, 12, 6));
    assert_eq!(sunday.week_end(), date(2026, 12, 6));
}

#[test]
fn a_subtask_rides_on_its_parents_card() {
    let mut child = work("child");
    child.parent_id = Some("parent".to_owned());
    let mut orphan = work("orphan");
    orphan.parent_id = Some("elsewhere".to_owned());
    let board = run(&[work("parent"), child, orphan], Columns::Section);
    assert_eq!(board[0].ids, ["parent", "orphan"]);
}

#[test]
fn a_recurring_task_has_one_card_on_its_current_date() {
    let mut weekly = on("weekly", date(2026, 12, 5));
    weekly.recurrence = Some(Recurrence {
        rule: "FREQ=DAILY".to_owned(),
        from_completion: false,
    });
    let board = run(&[weekly.clone(), weekly], Columns::Due);
    let total: usize = board.iter().map(|column| column.count).sum();
    assert_eq!(total, 1);
    assert_eq!(board[2].ids, ["weekly"]);
}

#[test]
fn moving_to_a_section_moves_the_subtasks_and_leaves_the_parent() {
    let mut child = work("child");
    child.parent_id = Some("parent".to_owned());
    let mut grandchild = work("grandchild");
    grandchild.parent_id = Some("child".to_owned());
    let tasks = vec![work("parent"), child, grandchild];
    let mut target = step("child", "none", "s-next");
    target.order = Some(2.5);
    let changed = moved(&tasks, Columns::Section, &target);
    let ids: Vec<&str> = changed.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(ids, ["child", "grandchild"]);
    assert!(
        changed
            .iter()
            .all(|t| t.section_id.as_deref() == Some("s-next") && t.updated_at == 99)
    );
    assert_eq!(changed[0].parent_id, None);
    assert!((changed[0].order - 2.5).abs() < f64::EPSILON);
    assert_eq!(changed[1].parent_id.as_deref(), Some("child"));
}

#[test]
fn moving_to_no_section_clears_it() {
    let tasks = vec![in_section("a", "s-next")];
    let changed = moved(&tasks, Columns::Section, &step("a", "s-next", "none"));
    assert_eq!(changed[0].section_id, None);
}

#[test]
fn a_section_of_another_project_or_a_missing_one_is_refused() {
    let (mut sections, labels) = (sections(), labels());
    sections.push(section("s-home", "home", "Home", 0.0));
    let scope = scope(&sections, &labels, TODAY);
    let tasks = vec![work("a")];
    assert!(
        place(
            &tasks,
            Columns::Section,
            &step("a", "none", "s-home"),
            &scope,
            1
        )
        .is_err()
    );
    assert!(
        place(
            &tasks,
            Columns::Section,
            &step("a", "none", "gone"),
            &scope,
            1
        )
        .is_err()
    );
    assert!(
        place(
            &tasks,
            Columns::Section,
            &step("missing", "none", "s-next"),
            &scope,
            1
        )
        .is_err()
    );
}

#[test]
fn reordering_in_a_column_changes_only_the_order() {
    let tasks = vec![in_section("a", "s-next")];
    let mut target = step("a", "s-next", "s-next");
    target.order = Some(-1.0);
    let changed = moved(&tasks, Columns::Section, &target);
    assert_eq!(changed.len(), 1);
    assert_eq!(changed[0].section_id.as_deref(), Some("s-next"));
    assert!((changed[0].order + 1.0).abs() < f64::EPSILON);
    let mut late = on("b", date(2026, 12, 20));
    late.priority = 2;
    let changed = moved(&[late.clone()], Columns::Due, &step("b", "later", "later"));
    assert_eq!(changed[0].due, late.due);
}

#[test]
fn moving_to_a_priority_column_sets_the_priority() {
    let changed = moved(&[work("a")], Columns::Priority, &step("a", "p4", "p1"));
    assert_eq!(changed[0].priority, 1);
    let (sections, labels) = (sections(), labels());
    let scope = scope(&sections, &labels, TODAY);
    for bad in ["p0", "p5", "high", ""] {
        assert!(
            place(
                &[work("a")],
                Columns::Priority,
                &step("a", "p4", bad),
                &scope,
                1
            )
            .is_err(),
            "{bad}"
        );
    }
}

#[test]
fn moving_between_label_columns_replaces_the_dragged_label() {
    let mut task = work("a");
    task.labels = vec!["l-home".to_owned(), "other".to_owned()];
    let changed = moved(
        &[task.clone()],
        Columns::Label,
        &step("a", "l-home", "l-errand"),
    );
    assert_eq!(changed[0].labels, ["other", "l-errand"]);
    // Onto a label it already has: the dragged one goes, no duplicate.
    task.labels = vec!["l-home".to_owned(), "l-errand".to_owned()];
    let changed = moved(
        &[task.clone()],
        Columns::Label,
        &step("a", "l-home", "l-errand"),
    );
    assert_eq!(changed[0].labels, ["l-errand"]);
    // To "No label": every label goes.
    let changed = moved(
        &[task.clone()],
        Columns::Label,
        &step("a", "l-home", "none"),
    );
    assert!(changed[0].labels.is_empty());
    // From "No label": the label is added.
    let changed = moved(&[work("b")], Columns::Label, &step("b", "none", "l-home"));
    assert_eq!(changed[0].labels, ["l-home"]);
}

#[test]
fn a_missing_label_is_refused() {
    let (sections, labels) = (sections(), labels());
    let scope = scope(&sections, &labels, TODAY);
    assert!(
        place(
            &[work("a")],
            Columns::Label,
            &step("a", "none", "gone"),
            &scope,
            1
        )
        .is_err()
    );
}

#[test]
fn due_moves_follow_the_columns() {
    let past = Due::at(date(2026, 12, 1), time(9, 30, 0, 0));
    let cases = [
        (Some(past), "today", Some(Due::at(TODAY, time(9, 30, 0, 0)))),
        (None, "today", Some(Due::day(TODAY))),
        (None, "overdue", Some(Due::day(TODAY))),
        (
            Some(past),
            "this-week",
            Some(Due::at(date(2026, 12, 5), time(9, 30, 0, 0))),
        ),
        (None, "later", Some(Due::day(date(2026, 12, 7)))),
        (Some(past), "no-date", None),
    ];
    for (start, to, expected) in cases {
        let mut task = work("a");
        task.due = start;
        let from = {
            let (sections, labels) = (sections(), labels());
            bucket(start, &scope(&sections, &labels, TODAY))
        };
        let changed = moved(&[task], Columns::Due, &step("a", from, to));
        assert_eq!(changed[0].due, expected, "{from} to {to}");
    }
}

#[test]
fn a_date_already_in_the_column_is_kept() {
    let (sections, labels) = (sections(), labels());
    let scope = scope(&sections, &labels, TODAY);
    let sunday = Some(Due::day(date(2026, 12, 6)));
    assert_eq!(due("this-week", sunday, &scope), Ok(sunday));
    let far = Some(Due::day(date(2027, 3, 1)));
    assert_eq!(due("later", far, &scope), Ok(far));
}

#[test]
fn this_week_on_its_last_day_is_refused() {
    let (sections, labels) = (sections(), labels());
    let sunday = scope(&sections, &labels, date(2026, 12, 6));
    assert!(due("this-week", None, &sunday).is_err());
    assert!(due("someday", None, &sunday).is_err());
}

#[test]
fn clearing_a_recurring_tasks_date_stops_the_repeat() {
    let mut task = on("a", TODAY);
    task.recurrence = Some(Recurrence {
        rule: "FREQ=WEEKLY".to_owned(),
        from_completion: false,
    });
    let changed = moved(
        &[task.clone()],
        Columns::Due,
        &step("a", "today", "no-date"),
    );
    assert_eq!((changed[0].due, &changed[0].recurrence), (None, &None));
    // Moving it to another date keeps it repeating from there.
    let changed = moved(&[task], Columns::Due, &step("a", "today", "later"));
    assert!(changed[0].recurrence.is_some());
    assert_eq!(changed[0].due, Some(Due::day(date(2026, 12, 7))));
}

#[test]
fn prefill_gives_the_columns_value() {
    let (sections, labels) = (sections(), labels());
    let scope = scope(&sections, &labels, TODAY);
    let section = prefill(Columns::Section, "s-next", Some("work"), &scope).expect("valid");
    assert_eq!(section.project_id.as_deref(), Some("work"));
    assert_eq!(section.section_id.as_deref(), Some("s-next"));
    let loose = prefill(Columns::Section, "none", Some("work"), &scope).expect("valid");
    assert_eq!(loose.section_id, None);
    let urgent = prefill(Columns::Priority, "p1", None, &scope).expect("valid");
    assert_eq!(urgent.priority, Some(1));
    let tagged = prefill(Columns::Label, "l-home", None, &scope).expect("valid");
    assert_eq!(tagged.labels, ["l-home"]);
    assert!(
        prefill(Columns::Label, "none", None, &scope)
            .expect("valid")
            .labels
            .is_empty()
    );
    let later = prefill(Columns::Due, "later", None, &scope).expect("valid");
    assert_eq!(later.date, Some(date(2026, 12, 7)));
    let undated = prefill(Columns::Due, "no-date", None, &scope).expect("valid");
    assert!(undated.undated && undated.date.is_none());
}
