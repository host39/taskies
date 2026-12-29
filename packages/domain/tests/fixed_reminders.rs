use jiff::civil::{DateTime, date};
use serde_json::{Value, json};
use taskies_domain::defaults::{self, Catalog, Layers};
use taskies_domain::reminders::{self, Options, Reason, Snooze};
use taskies_domain::sync::{self, Kind};
use taskies_domain::{Due, NewTask, Recurrence, Reminder, Task, TaskDefaults, TaskPatch};

fn task(times: &[DateTime]) -> Task {
    NewTask {
        title: "Pay rent".into(),
        project_id: "inbox".into(),
        reminders: times
            .iter()
            .map(|&at| Reminder::AtDateTime { at })
            .collect(),
        ..NewTask::default()
    }
    .create("desk".into(), 1)
    .expect("valid task")
}

#[test]
fn the_stored_time_is_canonical_local_and_independent_of_the_clock() {
    let old =
        json!({"id":"desk","projectId":"inbox","title":"Pay rent","createdAt":1,"updatedAt":1});
    Kind::Tasks.check_incoming("desk", &old).expect("old row");
    let mut invalid = old.clone();
    invalid["reminders"] = json!([{"kind":"atDateTime","at":"2027-01-03T08:30:00Z"}]);
    assert!(Kind::Tasks.check_incoming("desk", &invalid).is_err());
    let mut stored: Task = serde_json::from_value(old).expect("old row");
    assert!(stored.reminders.is_empty());
    let reminders = json!([
        {"kind":"atDue"},
        {"kind":"atDateTime","at":"2000-02-29T08:12:34"}
    ]);
    let patch: TaskPatch = serde_json::from_value(json!({"reminders":reminders})).expect("patch");
    stored.apply(patch, 2).expect("past date");
    let dates: TaskPatch = serde_json::from_value(json!({
        "start":{"date":"2027-01-03"}, "due":{"date":"2027-01-04"}
    }))
    .expect("dates");
    stored.apply(dates, 3).expect("reschedule");
    let row = serde_json::to_value(&stored).expect("stored task");
    Kind::Tasks.check_incoming("desk", &row).expect("sync");
    assert_eq!(row["reminders"], reminders);
    assert_eq!(serde_json::from_value::<Task>(row).expect("read"), stored);
}

#[test]
fn rejects_partial_invalid_or_zoned_times_and_unrelated_fields() {
    for value in [
        Value::Null,
        json!(42),
        json!("0000-01-01T10:00:00"),
        json!("2027-02-29T08:30:00"),
        json!("2027-01-03"),
        json!("2027-01-03T08:30"),
        json!("2027-01-03T08:30:60"),
        json!("2027-01-03T08:30:00.123"),
        json!("2027-01-03T08:30:00Z"),
        json!("2027-01-03T08:30:00+02:00"),
        json!("2027-01-03T08:30:00[Europe/Berlin]"),
    ] {
        let input = json!({"reminders":[{"kind":"atDateTime","at":value}]});
        assert!(
            serde_json::from_value::<TaskPatch>(input).is_err(),
            "{value}"
        );
    }
    for value in [
        json!({"kind":"atDateTime"}),
        json!({"kind":"atDateTime","at":"2027-01-03T08:30:00","minutes":1}),
    ] {
        assert!(serde_json::from_value::<Reminder>(value).is_err());
    }
}

#[test]
fn task_choices_never_become_defaults() {
    let at = date(2027, 1, 3).at(8, 30, 0, 0);
    let global = TaskDefaults {
        reminders: Some(vec![Reminder::AtDue, Reminder::AtDateTime { at }]),
        ..TaskDefaults::default()
    };
    assert!(global.clone().clean().is_err());
    let mut layers = Layers {
        global,
        ..Layers::default()
    };
    let catalog = Catalog {
        projects: &[],
        sections: &[],
        labels: &[],
    };
    assert_eq!(
        defaults::resolve(&layers, catalog, at.date()).reminders,
        [Reminder::AtDue]
    );
    layers.typed.reminders = Some(vec![Reminder::AtDateTime { at }]);
    assert_eq!(
        defaults::resolve(&layers, catalog, at.date()).reminders,
        [Reminder::AtDateTime { at }]
    );
}

#[test]
fn undated_tasks_ring_once_per_distinct_time_and_respect_snoozes() {
    let day = date(2027, 1, 3);
    let after = day.at(8, 0, 0, 0);
    let early = day.at(8, 30, 0, 0);
    let late = day.at(9, 0, 0, 0);
    let mut tasks = [task(&[late, early, early])];
    let options = Options::default();
    assert_eq!(tasks[0].reminders.len(), 2);
    assert_eq!(
        reminders::first(&tasks[0].reminders[0], None, None, &options),
        Some(late)
    );
    assert_eq!(
        reminders::next(&tasks, &[], after, 1, &options),
        Some(early)
    );
    assert_eq!(reminders::next(&tasks, &[], early, 1, &options), Some(late));
    let upcoming = reminders::upcoming(&tasks, &[], after, late, &options, 2);
    assert_eq!(upcoming.len(), 2);
    assert_eq!(upcoming[0].at, early);
    assert_eq!(upcoming[1].at, late);
    assert_eq!(upcoming[1].reason, Reason::DateTime);
    assert_eq!(
        reminders::due(&tasks, &[], after, late, &options),
        upcoming[1..]
    );
    let snooze = Snooze {
        task_id: "desk".into(),
        until: early,
    };
    let quiet = reminders::upcoming(&tasks, &[snooze], after, late, &options, 2);
    assert_eq!(quiet[0].reason, Reason::Snooze);
    assert_eq!(quiet[1], upcoming[1]);
    tasks[0].completed_at = Some(2);
    assert!(reminders::upcoming(&tasks, &[], after, late, &options, 2).is_empty());
}

#[test]
fn coincident_relative_reminders_do_not_take_an_extra_device_slot() {
    let day = date(2027, 1, 3);
    let after = day.at(8, 0, 0, 0);
    let at = day.at(9, 0, 0, 0);
    let until = day.at(10, 0, 0, 0);
    let mut one = task(&[at, until]);
    one.due = Some(Due::day(day));
    one.reminders.insert(0, Reminder::AtDue);
    let tasks = [one];
    let options = Options::default();
    let ahead = reminders::upcoming(&tasks, &[], after, until, &options, 2);
    assert_eq!(ahead.len(), 2);
    assert_eq!(ahead[0].reason, Reason::DateTime);
    assert_eq!(ahead[1].at, until);
    assert_eq!(reminders::due(&tasks, &[], after, at, &options), ahead[..1]);
}

#[test]
fn rolling_uses_the_actual_due_displacement_including_completion_delays() {
    let day = date(2027, 1, 31);
    let at = date(2027, 1, 30).at(7, 30, 0, 0);
    let mut one = task(&[at]);
    one.due = Some(Due::day(day));
    one.recurrence = Some(Recurrence::new("FREQ=MONTHLY", false).expect("monthly"));
    let monthly = one.roll(2, at).expect("next month");
    assert_eq!(
        monthly.reminders,
        [Reminder::AtDateTime {
            at: date(2027, 2, 27).at(7, 30, 0, 0)
        }]
    );
    one.due = Some(Due::at(day, at.time()));
    one.recurrence = Some(Recurrence::new("FREQ=HOURLY", true).expect("hourly"));
    let hourly = one.roll(3, day.at(23, 45, 0, 0)).expect("next hour");
    assert_eq!(
        hourly.reminders,
        [Reminder::AtDateTime {
            at: date(2027, 1, 31).at(0, 45, 0, 0)
        }]
    );
}

#[test]
fn a_shared_task_keeps_the_fixed_reminder_in_the_owners_part() {
    let at = date(2027, 1, 3).at(8, 30, 0, 0);
    let mut task = task(&[at]);
    task.project_id = "shared-list".into();
    let row = serde_json::to_value(&task).expect("stored task");
    let parts = sync::split(Kind::Tasks, &row).expect("shared and private parts");
    assert!(parts.shared.get("reminders").is_none());
    assert_eq!(parts.own["reminders"], row["reminders"]);
    let restored = sync::join_incoming(Kind::Tasks, &task.id, &task.project_id, parts)
        .expect("owner can open their task");
    assert_eq!(restored, row);
}
