use jiff::civil::{Date, date, time};

use crate::defaults::{
    Catalog, Context, DueDefault, Layers, RepeatDefault, StartDefault, TaskDefaults, TimeDefault,
    Typed, resolve,
};
use crate::filter::fixtures::{label, project, section};
use crate::model::{Due, Label, Project, Recurrence, Reminder, ReminderMode, Section};

const TODAY: Date = date(2026, 12, 4);

struct Data {
    projects: Vec<Project>,
    sections: Vec<Section>,
    labels: Vec<Label>,
}

fn data() -> Data {
    let mut inbox = project("inbox", "Inbox", None, 0.0);
    inbox.inbox = true;
    let mut work = project("work", "Work", None, 1.0);
    work.defaults = Some(TaskDefaults {
        labels: Some(vec!["office".to_owned()]),
        due_time: Some(TimeDefault::At {
            time: time(9, 0, 0, 0),
        }),
        priority: Some(2),
        section_id: Some("next".to_owned()),
        ..TaskDefaults::default()
    });
    let mut ops = project("ops", "Ops", Some("work"), 2.0);
    ops.defaults = Some(TaskDefaults {
        priority: Some(1),
        ..TaskDefaults::default()
    });
    Data {
        projects: vec![inbox, work, ops, project("home", "Home", None, 3.0)],
        sections: vec![
            section("next", "work", "Next", 0.0),
            section("later", "work", "Later", 1.0),
            section("garden", "home", "Garden", 0.0),
        ],
        labels: vec![
            label("office", "office", 0.0),
            label("bills", "bills", 1.0),
            label("phone", "phone", 2.0),
        ],
    }
}

fn run(layers: &Layers) -> crate::commands::NewTask {
    let data = data();
    resolve(
        layers,
        Catalog {
            projects: &data.projects,
            sections: &data.sections,
            labels: &data.labels,
        },
        TODAY,
    )
}

fn global(defaults: TaskDefaults) -> Layers {
    Layers {
        global: defaults,
        ..Layers::default()
    }
}

#[test]
fn app_defaults_give_a_plain_inbox_task() {
    let task = run(&Layers::default());
    assert_eq!(task.project_id, "inbox");
    assert_eq!(task.section_id, None);
    assert_eq!(task.due, None);
    assert_eq!(task.start, None);
    assert_eq!(task.priority, Some(4));
    assert!(task.labels.is_empty());
    assert_eq!(task.recurrence, None);
    assert_eq!(task.notes, "");
    assert_eq!(
        task.reminders,
        vec![Reminder::AtStart, Reminder::AtDue, Reminder::Overdue]
    );
    assert_eq!(task.reminder_mode, ReminderMode::Once);
}

#[test]
fn relative_due_dates_count_from_today() {
    let cases = [
        (DueDefault::None, None),
        (DueDefault::Today, Some(TODAY)),
        (DueDefault::Tomorrow, Some(date(2026, 12, 5))),
        (DueDefault::DayAfter, Some(date(2026, 12, 6))),
        (DueDefault::NextWeek, Some(date(2026, 12, 11))),
        (DueDefault::InDays { days: 30 }, Some(date(2027, 1, 3))),
    ];
    for (default, expected) in cases {
        let task = run(&global(TaskDefaults {
            due: Some(default),
            ..TaskDefaults::default()
        }));
        assert_eq!(task.due.map(|due| due.date), expected, "{default:?}");
    }
}

#[test]
fn due_time_applies_to_any_date_without_one() {
    let at = |hour| TimeDefault::At {
        time: time(hour, 0, 0, 0),
    };
    let mut layers = global(TaskDefaults {
        due: Some(DueDefault::Tomorrow),
        due_time: Some(at(18)),
        ..TaskDefaults::default()
    });
    assert_eq!(
        run(&layers).due,
        Some(Due::at(date(2026, 12, 5), time(18, 0, 0, 0)))
    );
    // A parsed date without a time gets it too; a parsed time wins.
    layers.parsed.due = Some(Some(Due::day(date(2026, 12, 24))));
    assert_eq!(
        run(&layers).due,
        Some(Due::at(date(2026, 12, 24), time(18, 0, 0, 0)))
    );
    layers.parsed.due = Some(Some(Due::at(TODAY, time(7, 0, 0, 0))));
    assert_eq!(run(&layers).due, Some(Due::at(TODAY, time(7, 0, 0, 0))));
    // What the user picked in the editor is final.
    layers.typed.due = Some(Some(Due::day(TODAY)));
    assert_eq!(run(&layers).due, Some(Due::day(TODAY)));
    layers.typed.due = Some(None);
    assert_eq!(run(&layers).due, None);
}

#[test]
fn start_dates_relative_to_today_and_due() {
    let with = |start, due| {
        run(&global(TaskDefaults {
            start: Some(start),
            due: Some(due),
            due_time: Some(TimeDefault::At {
                time: time(17, 0, 0, 0),
            }),
            ..TaskDefaults::default()
        }))
        .start
    };
    let week = DueDefault::NextWeek;
    let due = date(2026, 12, 11);
    assert_eq!(with(StartDefault::None, week), None);
    assert_eq!(with(StartDefault::Today, week), Some(Due::day(TODAY)));
    assert_eq!(
        with(StartDefault::InDays { days: 2 }, week),
        Some(Due::day(date(2026, 12, 6)))
    );
    assert_eq!(with(StartDefault::DueDate, week), Some(Due::day(due)));
    assert_eq!(
        with(StartDefault::DueTime, week),
        Some(Due::at(due, time(17, 0, 0, 0)))
    );
    assert_eq!(
        with(StartDefault::BeforeDue { days: 1 }, week),
        Some(Due::day(date(2026, 12, 10)))
    );
    assert_eq!(
        with(StartDefault::BeforeDue { days: 7 }, week),
        Some(Due::day(TODAY))
    );
    // Relative to a due date that is not there: no start.
    assert_eq!(with(StartDefault::DueDate, DueDefault::None), None);
}

#[test]
fn start_time_applies_to_start_dates() {
    let task = run(&global(TaskDefaults {
        start: Some(StartDefault::Tomorrow),
        start_time: Some(TimeDefault::At {
            time: time(8, 30, 0, 0),
        }),
        ..TaskDefaults::default()
    }));
    assert_eq!(
        task.start,
        Some(Due::at(date(2026, 12, 5), time(8, 30, 0, 0)))
    );
}

#[test]
fn project_defaults_override_global_ones() {
    let mut layers = global(TaskDefaults {
        priority: Some(3),
        labels: Some(vec!["bills".to_owned()]),
        due: Some(DueDefault::Today),
        ..TaskDefaults::default()
    });
    layers.context.project_id = Some("work".to_owned());
    let task = run(&layers);
    assert_eq!(task.project_id, "work");
    assert_eq!(task.section_id.as_deref(), Some("next"));
    assert_eq!(task.priority, Some(2));
    assert_eq!(task.due, Some(Due::at(TODAY, time(9, 0, 0, 0))));
    // Labels add up: global first, then the project's.
    assert_eq!(task.labels, vec!["bills".to_owned(), "office".to_owned()]);
}

#[test]
fn sub_projects_inherit_their_parents_defaults() {
    let mut layers = Layers::default();
    layers.context.project_id = Some("ops".to_owned());
    let task = run(&layers);
    assert_eq!(task.priority, Some(1));
    assert_eq!(task.labels, vec!["office".to_owned()]);
    // The parent's section is not in this project.
    assert_eq!(task.section_id, None);
}

#[test]
fn a_project_can_turn_a_global_default_off() {
    let data = data();
    let mut projects = data.projects.clone();
    projects[3].defaults = Some(TaskDefaults {
        due: Some(DueDefault::None),
        ..TaskDefaults::default()
    });
    let mut layers = global(TaskDefaults {
        due: Some(DueDefault::Today),
        ..TaskDefaults::default()
    });
    layers.typed.project_id = Some("home".to_owned());
    let task = resolve(
        &layers,
        Catalog {
            projects: &projects,
            sections: &data.sections,
            labels: &data.labels,
        },
        TODAY,
    );
    assert_eq!(task.due, None);
}

#[test]
fn context_sets_date_labels_and_place() {
    let layers = Layers {
        context: Context {
            project_id: Some("home".to_owned()),
            section_id: Some("garden".to_owned()),
            labels: vec!["phone".to_owned()],
            date: Some(date(2026, 12, 9)),
            ..Context::default()
        },
        global: TaskDefaults {
            due: Some(DueDefault::Tomorrow),
            ..TaskDefaults::default()
        },
        ..Layers::default()
    };
    let task = run(&layers);
    assert_eq!(task.project_id, "home");
    assert_eq!(task.section_id.as_deref(), Some("garden"));
    assert_eq!(task.labels, vec!["phone".to_owned()]);
    assert_eq!(task.due, Some(Due::day(date(2026, 12, 9))));
}

#[test]
fn order_is_typed_then_parsed_then_context_then_project_then_global() {
    let mut layers = global(TaskDefaults {
        project_id: Some("home".to_owned()),
        priority: Some(4),
        ..TaskDefaults::default()
    });
    assert_eq!(run(&layers).project_id, "home");
    layers.context.project_id = Some("work".to_owned());
    assert_eq!(run(&layers).project_id, "work");
    assert_eq!(run(&layers).priority, Some(2));
    layers.parsed = Typed {
        project_id: Some("inbox".to_owned()),
        priority: Some(3),
        ..Typed::default()
    };
    let task = run(&layers);
    assert_eq!(
        (task.project_id.as_str(), task.priority),
        ("inbox", Some(3))
    );
    layers.typed = Typed {
        project_id: Some("work".to_owned()),
        priority: Some(1),
        ..Typed::default()
    };
    let task = run(&layers);
    assert_eq!((task.project_id.as_str(), task.priority), ("work", Some(1)));
}

#[test]
fn a_section_from_another_project_is_dropped() {
    let mut layers = Layers::default();
    layers.context.project_id = Some("home".to_owned());
    layers.context.section_id = Some("garden".to_owned());
    layers.typed.project_id = Some("inbox".to_owned());
    assert_eq!(run(&layers).section_id, None);
}

#[test]
fn typed_labels_replace_and_unknown_ids_are_dropped() {
    let mut layers = global(TaskDefaults {
        labels: Some(vec!["bills".to_owned(), "gone".to_owned()]),
        ..TaskDefaults::default()
    });
    layers.parsed.labels = Some(vec!["phone".to_owned()]);
    assert_eq!(
        run(&layers).labels,
        vec!["bills".to_owned(), "phone".to_owned()]
    );
    layers.typed.labels = Some(vec!["office".to_owned()]);
    assert_eq!(run(&layers).labels, vec!["office".to_owned()]);
}

#[test]
fn a_default_repeat_gets_a_due_date() {
    let recurrence = Recurrence {
        rule: "FREQ=MONTHLY;BYMONTHDAY=1".to_owned(),
        from_completion: false,
    };
    let mut layers = global(TaskDefaults {
        recurrence: Some(RepeatDefault::Every {
            recurrence: recurrence.clone(),
        }),
        ..TaskDefaults::default()
    });
    let task = run(&layers);
    assert_eq!(task.recurrence, Some(recurrence));
    assert_eq!(task.due, Some(Due::day(date(2027, 1, 1))));
    // "Does not repeat" typed in the editor wins.
    layers.typed.recurrence = Some(None);
    let task = run(&layers);
    assert_eq!((task.recurrence, task.due), (None, None));
}

#[test]
fn notes_reminders_and_mode_fall_through() {
    let mut layers = global(TaskDefaults {
        notes: Some("Checklist:".to_owned()),
        reminders: Some(vec![Reminder::BeforeDue { minutes: 60 }]),
        reminder_mode: Some(ReminderMode::Nonstop),
        ..TaskDefaults::default()
    });
    let task = run(&layers);
    assert_eq!(task.notes, "Checklist:");
    assert_eq!(task.reminders, vec![Reminder::BeforeDue { minutes: 60 }]);
    assert_eq!(task.reminder_mode, ReminderMode::Nonstop);
    layers.typed.notes = Some(String::new());
    layers.typed.reminders = Some(Vec::new());
    let task = run(&layers);
    assert_eq!(task.notes, "");
    assert!(task.reminders.is_empty());
}

#[test]
fn resolved_tasks_are_created_with_every_field() {
    let mut layers = global(TaskDefaults {
        start: Some(StartDefault::BeforeDue { days: 1 }),
        ..TaskDefaults::default()
    });
    layers.typed.title = Some("Pay rent".to_owned());
    layers.parsed.recurrence = Some(Some(Recurrence {
        rule: "FREQ=MONTHLY;BYMONTHDAY=1".to_owned(),
        from_completion: false,
    }));
    let task = run(&layers).create("t1".to_owned(), 1).expect("valid");
    assert_eq!(task.title, "Pay rent");
    assert_eq!(task.due, Some(Due::day(date(2027, 1, 1))));
    assert_eq!(task.start, Some(Due::day(date(2026, 12, 31))));
    assert!(task.is_recurring());
    assert_eq!(task.reminders.len(), 3);
}

#[test]
fn clean_checks_every_field() {
    let bad = [
        TaskDefaults {
            priority: Some(5),
            ..TaskDefaults::default()
        },
        TaskDefaults {
            due: Some(DueDefault::InDays { days: 5_000 }),
            ..TaskDefaults::default()
        },
        TaskDefaults {
            start: Some(StartDefault::BeforeDue { days: 5_000 }),
            ..TaskDefaults::default()
        },
        TaskDefaults {
            recurrence: Some(RepeatDefault::Every {
                recurrence: Recurrence {
                    rule: "FREQ=SOMETIMES".to_owned(),
                    from_completion: false,
                },
            }),
            ..TaskDefaults::default()
        },
        TaskDefaults {
            reminders: Some(vec![Reminder::BeforeDue { minutes: 0 }]),
            ..TaskDefaults::default()
        },
    ];
    for defaults in bad {
        assert!(defaults.clone().clean().is_err(), "{defaults:?}");
    }
    let cleaned = TaskDefaults {
        recurrence: Some(RepeatDefault::Every {
            recurrence: Recurrence {
                rule: "freq=weekly;interval=2".to_owned(),
                from_completion: true,
            },
        }),
        labels: Some(vec!["a".to_owned(), "a".to_owned(), String::new()]),
        project_id: Some(String::new()),
        ..TaskDefaults::default()
    }
    .clean()
    .expect("valid");
    assert_eq!(
        cleaned.recurrence,
        Some(RepeatDefault::Every {
            recurrence: Recurrence {
                rule: "FREQ=WEEKLY;INTERVAL=2".to_owned(),
                from_completion: true,
            }
        })
    );
    assert_eq!(cleaned.labels, Some(vec!["a".to_owned()]));
    assert_eq!(cleaned.project_id, None);
}

#[test]
fn defaults_serialize_compactly() {
    let json = serde_json::to_value(TaskDefaults {
        due: Some(DueDefault::InDays { days: 3 }),
        due_time: Some(TimeDefault::At {
            time: time(9, 0, 0, 0),
        }),
        start: Some(StartDefault::BeforeDue { days: 1 }),
        ..TaskDefaults::default()
    })
    .expect("serializes");
    assert_eq!(
        json,
        serde_json::json!({
            "due": { "kind": "inDays", "days": 3 },
            "dueTime": { "kind": "at", "time": "09:00:00" },
            "start": { "kind": "beforeDue", "days": 1 },
        })
    );
    let empty: TaskDefaults = serde_json::from_value(serde_json::json!({})).expect("parses");
    assert_eq!(empty, TaskDefaults::default());
}

#[test]
fn an_undated_context_drops_default_dates_and_repeats() {
    let mut layers = global(TaskDefaults {
        due: Some(DueDefault::Today),
        recurrence: Some(RepeatDefault::Every {
            recurrence: Recurrence {
                rule: "FREQ=WEEKLY".to_owned(),
                from_completion: false,
            },
        }),
        ..TaskDefaults::default()
    });
    layers.context = Context {
        undated: true,
        ..Context::default()
    };
    let task = run(&layers);
    assert_eq!((task.due, task.recurrence), (None, None));
    // A date typed in the title still wins.
    layers.parsed.due = Some(Some(Due::day(date(2026, 12, 7))));
    assert_eq!(run(&layers).due, Some(Due::day(date(2026, 12, 7))));
}

#[test]
fn a_context_priority_wins_over_project_defaults() {
    let mut layers = Layers {
        context: Context {
            project_id: Some("work".to_owned()),
            priority: Some(1),
            ..Context::default()
        },
        ..Layers::default()
    };
    assert_eq!(run(&layers).priority, Some(1));
    layers.parsed.priority = Some(3);
    assert_eq!(run(&layers).priority, Some(3));
}
