use super::*;
use crate::filter::fixtures::{Data, clock, due, due_at, friday, task};
use crate::model::Task;
use jiff::civil::{Date, date, time};

fn one(query: &str) -> Filter {
    let mut filters = parse(query).unwrap_or_else(|error| panic!("{query}: {error:?}"));
    assert_eq!(filters.len(), 1, "{query}");
    filters.remove(0)
}

fn ids(query: &str, data: &Data, clock: Clock) -> Vec<String> {
    select(&[one(query)], &data.tasks, &data.context(clock)).remove(0)
}

fn check_ids(query: &str, data: &Data, clock: Clock, expected: &[&str]) {
    assert_eq!(ids(query, data, clock), expected, "{query}");
}

/// Today is Friday 2026-12-04, noon.
fn dated() -> Data {
    let mut done = due(task("done-today", "inbox"), date(2026, 12, 4));
    done.completed_at = Some(1);
    Data::new(vec![
        due(task("yesterday", "inbox"), date(2026, 12, 3)),
        due(task("today", "inbox"), date(2026, 12, 4)),
        due_at(
            task("today-9", "inbox"),
            date(2026, 12, 4),
            time(9, 0, 0, 0),
        ),
        due_at(
            task("today-15", "inbox"),
            date(2026, 12, 4),
            time(15, 0, 0, 0),
        ),
        due(task("saturday", "inbox"), date(2026, 12, 5)),
        due(task("sunday", "inbox"), date(2026, 12, 6)),
        due(task("monday", "inbox"), date(2026, 12, 7)),
        due(task("next-sunday", "inbox"), date(2026, 12, 13)),
        due(task("next-monday", "inbox"), date(2026, 12, 14)),
        due(task("month-end", "inbox"), date(2026, 12, 31)),
        due(task("january", "inbox"), date(2027, 1, 1)),
        task("undated", "inbox"),
        done,
    ])
}

#[test]
fn date_keywords() {
    let data = dated();
    let now = friday();
    let cases: &[(&str, &[&str])] = &[
        ("today", &["today", "today-9", "today-15"]),
        ("TODAY", &["today", "today-9", "today-15"]),
        ("tomorrow", &["saturday"]),
        ("yesterday", &["yesterday"]),
        ("overdue", &["yesterday", "today-9"]),
        ("no date", &["undated"]),
        ("No   Date", &["undated"]),
        (
            "next 3 days",
            &[
                "today", "today-9", "today-15", "saturday", "sunday", "monday",
            ],
        ),
        (
            "3 days",
            &[
                "today", "today-9", "today-15", "saturday", "sunday", "monday",
            ],
        ),
        ("next 0 days", &["today", "today-9", "today-15"]),
        ("1 day", &["today", "today-9", "today-15", "saturday"]),
        (
            "this week",
            &[
                "yesterday",
                "today",
                "today-9",
                "today-15",
                "saturday",
                "sunday",
            ],
        ),
        ("next week", &["monday", "next-sunday"]),
        ("due: 2026-12-31", &["month-end"]),
        ("due: tomorrow", &["saturday"]),
        ("due: -1 days", &["yesterday"]),
        ("due:+3 days", &["monday"]),
        ("due before: today", &["yesterday"]),
        (
            "due after: +9 days",
            &["next-monday", "month-end", "january"],
        ),
        ("due after: 2026-12-31", &["january"]),
        ("Due Before: Yesterday", &[]),
    ];
    for (query, expected) in cases {
        check_ids(query, &data, now, expected);
    }
    assert_eq!(ids("has date", &data, now).len(), 11);
    assert_eq!(ids("this month", &data, now).len(), 10);
}

#[test]
fn overdue_uses_the_time_of_day() {
    let data = dated();
    let mut early = friday();
    early.now = time(8, 0, 0, 0);
    check_ids("overdue", &data, early, &["yesterday"]);
    let mut late = friday();
    late.now = time(23, 0, 0, 0);
    check_ids(
        "overdue",
        &data,
        late,
        &["yesterday", "today-9", "today-15"],
    );
}

#[test]
fn completed_tasks_are_left_out_unless_named() {
    let data = dated();
    let now = friday();
    check_ids("completed", &data, now, &["done-today"]);
    check_ids("today & completed", &data, now, &["done-today"]);
    check_ids(
        "today & (open | completed)",
        &data,
        now,
        &["today", "today-9", "today-15", "done-today"],
    );
    check_ids(
        "today & !completed",
        &data,
        now,
        &["today", "today-9", "today-15"],
    );
    assert_eq!(ids("all", &data, now).len(), 12);
    assert!(!ids("open", &data, now).contains(&"done-today".to_owned()));
    let all = one("all");
    let context = data.context(now);
    let done = &data.tasks[12];
    assert!(!matches(&all, done, &context));
    assert!(matches(&one("completed"), done, &context));
}

#[test]
fn week_boundaries_start_on_monday() {
    let data = dated();
    // On Sunday the week still began on Monday 2026-11-30.
    check_ids(
        "this week",
        &data,
        clock(date(2026, 12, 6)),
        &[
            "yesterday",
            "today",
            "today-9",
            "today-15",
            "saturday",
            "sunday",
        ],
    );
    // On Monday a new week starts.
    check_ids(
        "this week",
        &data,
        clock(date(2026, 12, 7)),
        &["monday", "next-sunday"],
    );
    check_ids(
        "next week",
        &data,
        clock(date(2026, 12, 7)),
        &["next-monday"],
    );
    // Across the end of the year: the week of 2027-01-01 starts on 2026-12-28.
    check_ids(
        "this week",
        &data,
        clock(date(2026, 12, 31)),
        &["month-end", "january"],
    );
}

#[test]
fn month_ends_and_leap_day() {
    let data = Data::new(vec![
        due(task("feb-28", "inbox"), date(2028, 2, 28)),
        due(task("leap", "inbox"), date(2028, 2, 29)),
        due(task("mar-1", "inbox"), date(2028, 3, 1)),
        due(task("jan-31", "inbox"), date(2028, 1, 31)),
    ]);
    check_ids("tomorrow", &data, clock(date(2028, 2, 28)), &["leap"]);
    check_ids("tomorrow", &data, clock(date(2028, 2, 29)), &["mar-1"]);
    check_ids("yesterday", &data, clock(date(2028, 3, 1)), &["leap"]);
    check_ids(
        "this month",
        &data,
        clock(date(2028, 2, 29)),
        &["feb-28", "leap"],
    );
    check_ids("due: 2028-02-29", &data, clock(date(2028, 1, 1)), &["leap"]);
    check_ids(
        "next 29 days",
        &data,
        clock(date(2028, 1, 31)),
        &["feb-28", "leap", "jan-31"],
    );
    check_ids(
        "due before: +1 days",
        &data,
        clock(date(2028, 2, 28)),
        &["feb-28", "jan-31"],
    );
    check_ids("this month", &data, clock(date(2028, 1, 31)), &["jan-31"]);
}

#[test]
fn creation_and_change_dates_use_the_offset() {
    // 2026-12-03 23:30 UTC, which is 2026-12-04 00:30 at UTC+01:00.
    let stamp = 1_796_340_600_000;
    assert_eq!(
        crate::filter::context::epoch_days(date(2026, 12, 3)) * 86_400_000
            + 23 * 3_600_000
            + 1_800_000,
        stamp
    );
    let mut created = task("t", "inbox");
    created.created_at = stamp;
    created.updated_at = stamp;
    let data = Data::new(vec![created]);
    let utc = friday();
    let mut paris = friday();
    paris.offset_minutes = 60;
    check_ids("created before: today", &data, utc, &["t"]);
    check_ids("created before: today", &data, paris, &[]);
    check_ids("created after: yesterday", &data, utc, &[]);
    check_ids("created after: yesterday", &data, paris, &["t"]);
    check_ids("modified after: 2026-12-02", &data, utc, &["t"]);
    check_ids("modified before: 2026-12-04", &data, utc, &["t"]);
    check_ids("modified before: 2026-12-04", &data, paris, &[]);
    let mut west = friday();
    west.offset_minutes = -300;
    check_ids("created after: 2026-12-02", &data, west, &["t"]);
    check_ids("created after: 2026-12-03", &data, west, &[]);
}

fn rich() -> Data {
    let mut tasks = Vec::new();
    let mut add = |id: &str, project: &str, change: &dyn Fn(&mut Task)| {
        let mut task = task(id, project);
        change(&mut task);
        tasks.push(task);
    };
    add("p1", "work", &|t| t.priority = 1);
    add("p2", "work", &|t| {
        t.priority = 2;
        t.section_id = Some("s-next".to_owned());
        t.labels = vec!["l-home".to_owned()];
    });
    add("p3", "client", &|t| {
        t.priority = 3;
        t.section_id = Some("s-later".to_owned());
        t.recurrence = Some(crate::model::Recurrence {
            rule: "FREQ=WEEKLY".to_owned(),
            from_completion: false,
        });
    });
    add("deep", "deep", &|t| {
        t.labels = vec!["l-errand".to_owned(), "l-home".to_owned()]
    });
    add("stuff", "stuff", &|t| t.priority = 1);
    add("inbox", "inbox", &|t| {
        t.title = "Crème brûlée".to_owned();
        t.labels = vec!["l-cafe".to_owned()];
    });
    add("home", "home", &|t| {
        t.section_id = Some("s-home".to_owned());
        t.notes = "Buy MILK and eggs".to_owned();
    });
    add("child", "home", &|t| {
        t.parent_id = Some("home".to_owned());
        t.section_id = Some("s-home".to_owned());
        t.notes = "   ".to_owned();
    });
    Data::new(tasks)
}

#[test]
fn priorities_projects_sections_labels() {
    let data = rich();
    let now = friday();
    let cases: &[(&str, &[&str])] = &[
        ("p1", &["p1", "stuff"]),
        ("P2", &["p2"]),
        ("p3", &["p3"]),
        ("p4", &["deep", "inbox", "home", "child"]),
        ("no priority", &["deep", "inbox", "home", "child"]),
        ("#Work", &["p1", "p2"]),
        ("#work", &["p1", "p2"]),
        ("##Work", &["p1", "p2", "p3", "deep"]),
        ("##client a", &["p3", "deep"]),
        ("#Work stuff & p1", &["stuff"]),
        ("#Work stuff|#Home", &["stuff", "home", "child"]),
        ("#Inbox", &["inbox"]),
        ("#inbox", &["inbox"]),
        ("#Nowhere", &[]),
        ("/Next", &["p2", "home", "child"]),
        ("#Work & /Next", &["p2"]),
        ("/later", &["p3"]),
        ("@home", &["p2", "deep"]),
        ("@HOME & @errand", &["deep"]),
        ("@café", &["inbox"]),
        ("no labels", &["p1", "p3", "stuff", "home", "child"]),
        ("has labels", &["p2", "deep", "inbox"]),
        ("subtask", &["child"]),
        ("parent", &["home"]),
        ("has notes", &["home"]),
        ("recurring", &["p3"]),
        (
            "!recurring",
            &["p1", "p2", "deep", "stuff", "inbox", "home", "child"],
        ),
        ("recurring & ##Work", &["p3"]),
        ("recurring & #Work", &[]),
    ];
    for (query, expected) in cases {
        check_ids(query, &data, now, expected);
    }
}

#[test]
fn search_matches_title_notes_and_labels() {
    let data = rich();
    let now = friday();
    check_ids("search: CREME", &data, now, &["inbox"]);
    check_ids("search: brulee creme", &data, now, &["inbox"]);
    check_ids("search: cafe", &data, now, &["inbox"]);
    check_ids("search: milk eggs", &data, now, &["home"]);
    check_ids("search: milk bread", &data, now, &[]);
    check_ids("search: errand & p4", &data, now, &["deep"]);
    let context = data.context(now);
    assert_eq!(search("  Crème ", &data.tasks, &context), vec!["inbox"]);
    assert_eq!(
        search("home", &data.tasks, &context),
        vec!["p2", "deep", "home"]
    );
    assert!(search("   ", &data.tasks, &context).is_empty());

    let mut done = data.tasks[5].clone();
    done.completed_at = Some(5);
    let finished = Data::new(vec![done]);
    let context = finished.context(now);
    assert!(search("creme", &finished.tasks, &context).is_empty());
    check_ids("search: creme & completed", &finished, now, &["inbox"]);
}

#[test]
fn precedence_is_not_then_and_then_or() {
    let p = |level| Filter::Priority { level };
    let home = Filter::Label {
        name: "home".to_owned(),
    };
    assert_eq!(
        one("p1 | p2 & @home"),
        Filter::Or {
            filters: vec![
                p(1),
                Filter::And {
                    filters: vec![p(2), home.clone()]
                }
            ]
        }
    );
    assert_eq!(
        one("(p1 | p2) & @home"),
        Filter::And {
            filters: vec![
                Filter::Or {
                    filters: vec![p(1), p(2)]
                },
                home.clone()
            ]
        }
    );
    assert_eq!(
        one("!p1 & p2"),
        Filter::And {
            filters: vec![
                Filter::Not {
                    filter: Box::new(p(1))
                },
                p(2)
            ]
        }
    );
    assert_eq!(
        one("p1 & p2 & p3 | p4"),
        Filter::Or {
            filters: vec![
                Filter::And {
                    filters: vec![p(1), p(2), p(3)]
                },
                p(4)
            ]
        }
    );
    assert_eq!(
        one("!(p1 | p2)"),
        Filter::Not {
            filter: Box::new(Filter::Or {
                filters: vec![p(1), p(2)]
            })
        }
    );
    let data = rich();
    check_ids("p2 | p1 & #Work stuff", &data, friday(), &["p2", "stuff"]);
    check_ids("(p2 | p1) & #Work stuff", &data, friday(), &["stuff"]);
}

#[test]
fn commas_separate_queries() {
    let filters = parse("today, p1 ,@home").expect("parses");
    assert_eq!(filters.len(), 3);
    assert_eq!(filters[0], Filter::Today);
    assert_eq!(filters[1], Filter::Priority { level: 1 });
    let data = rich();
    let selected = select(&filters, &data.tasks, &data.context(friday()));
    assert_eq!(
        selected,
        vec![vec![], vec!["p1", "stuff"], vec!["p2", "deep"]]
    );
    assert_eq!(parse("   ").expect("blank"), Vec::<Filter>::new());
}

#[test]
fn errors_point_at_the_problem() {
    let cases: &[(&str, &str, usize, usize)] = &[
        ("due before:", "Expected a date after due before:", 0, 11),
        (
            "due before: soon",
            "Expected a date after due before:",
            12,
            16,
        ),
        ("p1 & ", "Expected a filter", 5, 5),
        ("(p1 | p2", "This ( is never closed", 0, 1),
        ("p1)", "This ) has no matching (", 2, 3),
        ("p5", "Priority must be p1, p2, p3 or p4", 0, 2),
        ("#", "Expected a project name after #", 0, 1),
        ("today & ##  ", "Expected a project name after ##", 8, 12),
        ("@", "Expected a label name after @", 0, 1),
        ("/ & p1", "Expected a section name after /", 0, 2),
        ("frobnicate", "Unknown filter \"frobnicate\"", 0, 10),
        ("& p1", "Expected a filter before &", 0, 1),
        ("today (p1)", "Expected &, | or , before (", 6, 7),
        ("due: 2027-02-29", "2027-02-29 is not a valid date", 5, 15),
        (
            "next 99999 days",
            "Expected a number of days from 0 to 10000",
            0,
            15,
        ),
        (
            "due: +99999 days",
            "Expected a number of days from 0 to 10000",
            5,
            16,
        ),
        ("search:", "Expected words after search:", 0, 7),
        ("foo: bar", "Unknown filter foo:", 0, 4),
        ("(today, p1)", "Expected ) before ,", 6, 7),
        ("p1,, p2", "Expected a filter before ,", 3, 4),
        ("#Café & frob", "Unknown filter \"frob\"", 8, 12),
        ("today,", "Expected a filter", 6, 6),
        ("!", "Expected a filter", 1, 1),
        ("()", "Expected a filter before )", 1, 2),
    ];
    for (query, message, start, end) in cases {
        let error = parse(query).expect_err(query);
        assert_eq!(
            error,
            FilterError {
                message: (*message).to_owned(),
                start: *start,
                end: *end,
            },
            "{query}"
        );
    }
}

#[test]
fn print_round_trips_parsed_queries() {
    let queries = [
        "today",
        "p1 | p2 & @home",
        "(p1 | p2) & @home",
        "!(today | overdue) & #Work",
        "##Work & /Next, @home | no labels",
        "due before: 2026-12-24 & created after: -3 days",
        "due: today | due: tomorrow | due: yesterday | due after: +12 days",
        "modified before: tomorrow | modified after: yesterday",
        "created before: 2028-02-29",
        "search: crème brûlée",
        "next 7 days & !subtask",
        "7 days",
        "this week | next week | this month",
        "recurring & has notes & parent",
        "completed | open",
        "!!p1",
        "#Work stuff & p1",
        "no priority",
        "has date & has labels | no date",
        "all, tomorrow, overdue",
        "((p1 | p2) & (p3 | p4)) | !(@a & @b)",
        "#R\\&D \\(old\\)",
        "search: a\\|b",
    ];
    for query in queries {
        let parsed = parse(query).expect(query);
        let printed = print(&parsed);
        assert_eq!(
            parse(&printed).expect(&printed),
            parsed,
            "{query} -> {printed}"
        );
        assert_eq!(
            print(&parse(&printed).expect(&printed)),
            printed,
            "stable: {printed}"
        );
    }
    assert_eq!(
        print(&parse("P1 | P2 & @Home").expect("parses")),
        "p1 | (p2 & @Home)"
    );
    assert_eq!(print(&parse("no priority").expect("parses")), "p4");
    assert_eq!(print(&parse("3 days").expect("parses")), "next 3 days");
    assert_eq!(
        print(&parse("due:+1 days,DUE BEFORE:-2 day").expect("parses")),
        "due: tomorrow, due before: -2 days"
    );
}

#[test]
fn print_round_trips_built_trees() {
    let name = |value: &str| value.to_owned();
    let trees = vec![
        Filter::Project {
            name: name("R&D (old), a|b \\ x"),
            subprojects: false,
        },
        Filter::Project {
            name: name("#hash"),
            subprojects: false,
        },
        Filter::Project {
            name: name("Client A"),
            subprojects: true,
        },
        Filter::Label { name: name("a,b") },
        Filter::Section {
            name: name("To do: soon"),
        },
        Filter::Search { text: name("x)y") },
        Filter::And {
            filters: vec![
                Filter::Or {
                    filters: vec![Filter::Today, Filter::Overdue],
                },
                Filter::Not {
                    filter: Box::new(Filter::And {
                        filters: vec![Filter::Subtask, Filter::HasNotes],
                    }),
                },
                Filter::Due {
                    date: DateRef::Date {
                        date: date(2028, 2, 29),
                    },
                },
                Filter::DueAfter {
                    date: DateRef::Relative { days: -30 },
                },
                Filter::NextDays { days: 14 },
            ],
        },
        Filter::Or {
            filters: vec![
                Filter::Or {
                    filters: vec![Filter::Today, Filter::Tomorrow],
                },
                Filter::Yesterday,
            ],
        },
    ];
    for tree in trees {
        let printed = print(std::slice::from_ref(&tree));
        assert_eq!(parse(&printed).expect(&printed), vec![tree], "{printed}");
    }
}

#[test]
fn serializes_as_tagged_camel_case() {
    let filter = one("#Work & !due before: 2026-12-24 & next 3 days | @home");
    let json = serde_json::to_value(&filter).expect("serializes");
    assert_eq!(
        json,
        serde_json::json!({
            "kind": "or",
            "filters": [
                {
                    "kind": "and",
                    "filters": [
                        { "kind": "project", "name": "Work", "subprojects": false },
                        {
                            "kind": "not",
                            "filter": {
                                "kind": "dueBefore",
                                "date": { "kind": "date", "date": "2026-12-24" }
                            }
                        },
                        { "kind": "nextDays", "days": 3 }
                    ]
                },
                { "kind": "label", "name": "home" }
            ]
        })
    );
    let back: Filter = serde_json::from_value(json).expect("parses");
    assert_eq!(back, filter);
    let relative = serde_json::to_value(one("due: tomorrow")).expect("serializes");
    assert_eq!(
        relative,
        serde_json::json!({ "kind": "due", "date": { "kind": "relative", "days": 1 } })
    );
}

#[test]
fn check_warns_about_unknown_names() {
    let data = rich();
    let context = data.context(friday());
    let filters =
        parse("#Work & /Nope | @nada, ##Gone & @NADA, #INBOX & /next & @Café").expect("parses");
    let warnings = check(&filters, &context);
    let found: Vec<(WarningKind, &str)> = warnings
        .iter()
        .map(|warning| (warning.kind, warning.name.as_str()))
        .collect();
    assert_eq!(
        found,
        vec![
            (WarningKind::Section, "Nope"),
            (WarningKind::Label, "nada"),
            (WarningKind::Project, "Gone"),
        ]
    );
    assert_eq!(warnings[2].message, "No project is named Gone");
}

fn sorted(data: &Data, sorts: &[Sort]) -> Vec<String> {
    let context = data.context(friday());
    let mut tasks: Vec<&Task> = data.tasks.iter().collect();
    sort(&mut tasks, sorts, &context);
    tasks.iter().map(|task| task.id.clone()).collect()
}

#[test]
fn sorts_by_due_with_undated_last() {
    let mut e = task("e", "inbox");
    e.order = 1.0;
    let data = Data::new(vec![
        e,
        task("d", "inbox"),
        due(task("a", "inbox"), date(2026, 12, 5)),
        due_at(task("b", "inbox"), date(2026, 12, 4), time(15, 0, 0, 0)),
        due(task("c", "inbox"), date(2026, 12, 4)),
    ]);
    assert_eq!(
        sorted(&data, &[Sort::ascending(SortKey::Due)]),
        ["b", "c", "a", "d", "e"]
    );
    assert_eq!(
        sorted(&data, &[Sort::descending(SortKey::Due)]),
        ["a", "c", "b", "d", "e"]
    );
    // No sort: manual order, then id.
    assert_eq!(sorted(&data, &[]), ["a", "b", "c", "d", "e"]);
    assert_eq!(
        sorted(&data, &[Sort::ascending(SortKey::Order)]),
        ["a", "b", "c", "d", "e"]
    );
}

#[test]
fn sorts_by_several_keys_with_ties() {
    let mut tasks = Vec::new();
    for (id, project, priority, title, order, created) in [
        ("1", "home", 2, "émile", 3.0, 10),
        ("2", "work", 1, "Eve", 2.0, 30),
        ("3", "inbox", 2, "adam", 1.0, 20),
        ("4", "deep", 2, "Émile", 0.0, 20),
        ("5", "client", 4, "bob", 0.0, 40),
    ] {
        let mut task = task(id, project);
        task.priority = priority;
        task.title = title.to_owned();
        task.order = order;
        task.created_at = created;
        task.updated_at = 100 - created;
        tasks.push(task);
    }
    let data = Data::new(tasks);
    assert_eq!(
        sorted(&data, &[Sort::ascending(SortKey::Title)]),
        ["3", "5", "4", "1", "2"]
    );
    assert_eq!(
        sorted(
            &data,
            &[
                Sort::ascending(SortKey::Priority),
                Sort::ascending(SortKey::Title)
            ]
        ),
        ["2", "3", "4", "1", "5"]
    );
    assert_eq!(
        sorted(&data, &[Sort::descending(SortKey::Priority)]),
        ["5", "4", "3", "1", "2"]
    );
    assert_eq!(
        sorted(&data, &[Sort::ascending(SortKey::Project)]),
        ["3", "2", "5", "4", "1"]
    );
    assert_eq!(
        sorted(&data, &[Sort::ascending(SortKey::Created)]),
        ["1", "4", "3", "2", "5"]
    );
    assert_eq!(
        sorted(&data, &[Sort::descending(SortKey::Modified)]),
        ["1", "4", "3", "2", "5"]
    );
    let json = serde_json::json!([{ "key": "due" }, { "key": "title", "descending": true }]);
    let parsed: Vec<Sort> = serde_json::from_value(json).expect("parses");
    assert_eq!(
        parsed,
        vec![
            Sort::ascending(SortKey::Due),
            Sort::descending(SortKey::Title)
        ]
    );
}

fn grouped(data: &Data, query: &str, by: GroupBy) -> Vec<(String, String, Vec<String>)> {
    let context = data.context(friday());
    run(&[one(query)], &data.tasks, &context, &[], by)
        .remove(0)
        .into_iter()
        .map(|group| (group.key, group.title, group.ids))
        .collect()
}

fn keys(groups: &[(String, String, Vec<String>)]) -> Vec<(&str, Vec<&str>)> {
    groups
        .iter()
        .map(|(key, _, ids)| (key.as_str(), ids.iter().map(String::as_str).collect()))
        .collect()
}

#[test]
fn groups_by_due_bucket() {
    let data = dated();
    let groups = grouped(&data, "all | completed", GroupBy::Due);
    assert_eq!(
        keys(&groups),
        vec![
            ("overdue", vec!["today-9", "yesterday"]),
            ("today", vec!["done-today", "today", "today-15"]),
            ("tomorrow", vec!["saturday"]),
            ("next-7-days", vec!["monday", "sunday"]),
            (
                "later",
                vec!["january", "month-end", "next-monday", "next-sunday"]
            ),
            ("no-date", vec!["undated"]),
        ]
    );
    let titles: Vec<&str> = groups.iter().map(|(_, title, _)| title.as_str()).collect();
    assert_eq!(
        titles,
        [
            "Overdue",
            "Today",
            "Tomorrow",
            "Next 7 days",
            "Later",
            "No date"
        ]
    );
    let mut past = due(task("past", "inbox"), date(2026, 12, 1));
    past.completed_at = Some(1);
    let data = Data::new(vec![past]);
    assert_eq!(
        keys(&grouped(&data, "completed", GroupBy::Due)),
        vec![("earlier", vec!["past"])]
    );
}

#[test]
fn groups_by_priority_project_label_and_section() {
    let data = rich();
    assert_eq!(
        keys(&grouped(&data, "all", GroupBy::Priority)),
        vec![
            ("p1", vec!["p1", "stuff"]),
            ("p2", vec!["p2"]),
            ("p3", vec!["p3"]),
            ("p4", vec!["child", "deep", "home", "inbox"]),
        ]
    );
    let projects = grouped(&data, "all", GroupBy::Project);
    assert_eq!(
        keys(&projects),
        vec![
            ("inbox", vec!["inbox"]),
            ("work", vec!["p1", "p2"]),
            ("client", vec!["p3"]),
            ("deep", vec!["deep"]),
            ("stuff", vec!["stuff"]),
            ("home", vec!["child", "home"]),
        ]
    );
    assert_eq!(projects[2].1, "Client A");
    let labels = grouped(&data, "all", GroupBy::Label);
    assert_eq!(
        keys(&labels),
        vec![
            ("l-home", vec!["deep", "p2"]),
            ("l-errand", vec!["deep"]),
            ("l-cafe", vec!["inbox"]),
            ("none", vec!["child", "home", "p1", "p3", "stuff"]),
        ]
    );
    assert_eq!(labels[3].1, "No labels");
    assert_eq!(
        keys(&grouped(&data, "all", GroupBy::Section)),
        vec![
            ("none", vec!["deep", "inbox", "p1", "stuff"]),
            ("s-next", vec!["p2"]),
            ("s-later", vec!["p3"]),
            ("s-home", vec!["child", "home"]),
        ]
    );
    assert_eq!(
        keys(&grouped(&data, "p1", GroupBy::None)),
        vec![("all", vec!["p1", "stuff"])]
    );
    assert!(grouped(&data, "p1 & p2", GroupBy::None).is_empty());
}

#[test]
fn groups_keep_the_sort_order() {
    let data = rich();
    let context = data.context(friday());
    let result = run(
        &parse("##Work, @home").expect("parses"),
        &data.tasks,
        &context,
        &[Sort::ascending(SortKey::Priority)],
        GroupBy::Project,
    );
    assert_eq!(result.len(), 2);
    let work: Vec<(&str, Vec<&str>)> = result[0]
        .iter()
        .map(|group| {
            (
                group.key.as_str(),
                group.ids.iter().map(String::as_str).collect(),
            )
        })
        .collect();
    assert_eq!(
        work,
        vec![
            ("work", vec!["p1", "p2"]),
            ("client", vec!["p3"]),
            ("deep", vec!["deep"])
        ]
    );
}

/// 10,000 tasks through parse, select, sort and group. Timing is measured with `--release`
/// outside the test suite; this only checks the pipeline holds together at that size.
#[test]
fn runs_the_pipeline_over_ten_thousand_tasks() {
    let projects = ["inbox", "work", "client", "deep", "stuff", "home"];
    let labels = ["l-home", "l-errand", "l-cafe"];
    let start = date(2026, 11, 1);
    let tasks: Vec<Task> = (0..10_000_i64)
        .map(|index| {
            let slot = usize::try_from(index).unwrap_or(0);
            let mut task = task(&format!("t{index}"), projects[slot % projects.len()]);
            task.title = format!("Task {index} crème {}", index % 97);
            task.priority = u8::try_from(index % 4).unwrap_or(0) + 1;
            if index % 5 != 0 {
                task.due = Some(crate::model::Due::day(
                    start.saturating_add(jiff::Span::new().days(index % 90)),
                ));
            }
            if index % 3 == 0 {
                task.labels = vec![labels[slot % labels.len()].to_owned()];
            }
            if index % 11 == 0 {
                task.completed_at = Some(index);
            }
            task.order = (index % 50) as f64;
            task.created_at = index * 1_000;
            task
        })
        .collect();
    let data = Data::new(tasks);
    let filters = parse(
        "(today | overdue | next 7 days) & !p4, ##Work & search: crème 4, @home | no date, all",
    )
    .expect("parses");
    let context = data.context(friday());
    let result = run(
        &filters,
        &data.tasks,
        &context,
        &[
            Sort::ascending(SortKey::Due),
            Sort::ascending(SortKey::Priority),
        ],
        GroupBy::Due,
    );
    assert_eq!(result.len(), 4);
    let total = |groups: &Vec<Group>| groups.iter().map(|group| group.ids.len()).sum::<usize>();
    assert!(total(&result[0]) > 0);
    assert!(total(&result[1]) > 0);
    assert!(total(&result[2]) > 0);
    // `all` holds every open task.
    assert_eq!(total(&result[3]), 10_000 - 10_000 / 11 - 1);
    let _: Date = context.clock.today;
}
