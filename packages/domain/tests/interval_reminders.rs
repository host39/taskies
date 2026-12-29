use jiff::civil::{DateTime, date, time};
use serde_json::json;
use taskies_domain::defaults::{self, Catalog, Layers};
use taskies_domain::reminders::{self, Options, QuietHours, Reason, Snooze, interval_ticks};
use taskies_domain::sync::{self, Kind};
use taskies_domain::{
    Due, NewTask, Recurrence, Reminder, ReminderMode, Task, TaskDefaults, TaskPatch,
};

fn task(id: &str, at: DateTime, minutes: u32) -> Task {
    NewTask {
        title: id.into(),
        project_id: "inbox".into(),
        reminders: vec![Reminder::Interval { at, minutes }],
        ..NewTask::default()
    }
    .create(id.into(), 1)
    .expect("valid task")
}

#[test]
fn accepts_only_local_anchors_and_positive_whole_minutes() {
    let at = "2027-01-03T08:30:12";
    let valid = json!({"kind":"interval","at":at,"minutes":90});
    let reminder: Reminder = serde_json::from_value(valid.clone()).expect("interval");
    assert_eq!(serde_json::to_value(reminder).expect("stored"), valid);
    for value in [
        json!(0),
        json!(-1),
        json!(1.5),
        json!(4_294_967_296u64),
        json!("5"),
        json!(null),
    ] {
        let patch = json!({"reminders":[{"kind":"interval","at":at,"minutes":value}]});
        assert!(serde_json::from_value::<TaskPatch>(patch).is_err());
    }
    for value in [
        json!({"kind":"interval","at":at}),
        json!({"kind":"interval","minutes":1}),
        json!({"kind":"interval","at":at,"minutes":1,"other":true}),
        json!({"kind":"interval","at":"2027-01-03T08:30:12Z","minutes":1}),
        json!({"kind":"interval","at":"2027-01-03T08:30:12.123","minutes":1}),
        json!({"kind":"interval","at":"2027-02-29T08:30:12","minutes":1}),
    ] {
        assert!(serde_json::from_value::<Reminder>(value).is_err());
    }
}

#[test]
fn preserves_private_task_data_and_rejects_invalid_edits() {
    let at = date(2027, 1, 3).at(8, 30, 0, 0);
    let mut one = task("one", at, 90);
    let repeat = one.reminders[0];
    let invalid = Reminder::Interval { at, minutes: 0 };
    assert!(
        NewTask {
            title: "Test".into(),
            project_id: "inbox".into(),
            reminders: vec![invalid],
            ..NewTask::default()
        }
        .create("two".into(), 1)
        .is_err()
    );
    let patch = |reminders| TaskPatch {
        reminders: Some(reminders),
        ..TaskPatch::default()
    };
    assert!(one.apply(patch(vec![invalid]), 2).is_err());
    assert_eq!(one.reminders, [repeat]);
    one.apply(patch(vec![repeat, repeat, Reminder::AtDue]), 3)
        .expect("edit");
    assert_eq!(one.reminders, [repeat, Reminder::AtDue]);
    let row = serde_json::to_value(&one).expect("stored task");
    let parts = sync::split(Kind::Tasks, &row).expect("split");
    assert!(parts.shared.get("reminders").is_none());
    assert_eq!(parts.own["reminders"], row["reminders"]);
    assert_eq!(
        sync::join_incoming(Kind::Tasks, &one.id, &one.project_id, parts).expect("join"),
        row
    );
    let mut broken = row;
    broken["reminders"][0]["minutes"] = json!(0);
    assert!(Kind::Tasks.check_incoming(&one.id, &broken).is_err());

    let global = TaskDefaults {
        reminders: Some(one.reminders),
        ..TaskDefaults::default()
    };
    assert!(global.clone().clean().is_err());
    let layers = Layers {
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
}

#[test]
fn jumps_to_adjacent_ticks_without_replaying_history() {
    let start = date(1, 1, 1).at(8, 15, 17, 0);
    let before = interval_ticks(start, 1, date(1, 1, 1).at(8, 15, 16, 0)).expect("before");
    assert_eq!((before.latest, before.next), (None, Some(start)));
    let last = date(9999, 12, 31).at(23, 59, 17, 0);
    let end = interval_ticks(start, 1, last).expect("last minute");
    assert_eq!((end.latest, end.next), (Some(last), None));
    assert!(interval_ticks(start, 0, last).is_none());
    assert!(
        interval_ticks(last, u32::MAX, last)
            .expect("max interval")
            .next
            .is_none()
    );
    let day = date(2027, 3, 14);
    let first = day.at(8, 30, 0, 0);
    let daily = interval_ticks(first, 1_440, first).expect("daily");
    assert_eq!(daily.latest, Some(first));
    assert_eq!(daily.next, Some(date(2027, 3, 15).at(8, 30, 0, 0)));
}

#[test]
fn starts_undated_and_stops_immediately_on_completion() {
    let day = date(2027, 1, 3);
    let at = day.at(8, 30, 17, 0);
    let after = day.at(8, 30, 16, 0);
    let mut tasks = [task("one", at, 90)];
    tasks[0].reminder_mode = ReminderMode::FiveTimes;
    let options = Options::default();
    assert_eq!(
        reminders::first(&tasks[0].reminders[0], None, None, &options),
        Some(at)
    );
    assert_eq!(reminders::next(&tasks, &[], after, 1, &options), Some(at));
    assert_eq!(
        reminders::next(&tasks, &[], at, 1, &options),
        Some(day.at(10, 0, 17, 0))
    );
    let until = day.at(11, 30, 17, 0);
    let alarms = reminders::due(&tasks, &[], after, until, &options);
    assert_eq!(alarms.len(), 1);
    assert_eq!(alarms[0].at, until);
    assert_eq!(alarms[0].reason, Reason::Interval { at, minutes: 90 });
    assert_eq!(alarms[0].mode, ReminderMode::FiveTimes);
    assert!(reminders::due(&tasks, &[], until, until, &options).is_empty());
    tasks[0].completed_at = Some(2);
    assert!(reminders::due(&tasks, &[], after, until, &options).is_empty());
    assert_eq!(reminders::next(&tasks, &[], after, 1, &options), None);
    assert!(reminders::upcoming(&tasks, &[], after, until, &options, 4).is_empty());
}

#[test]
fn limits_merged_alarms_after_resolving_ties() {
    let day = date(2027, 1, 3);
    let after = day.at(7, 59, 59, 0);
    let at = day.at(8, 0, 0, 0);
    let options = Options::default();
    let mut tasks = [task("b", at, 1), task("a", at, 2)];
    tasks[1].reminders.push(Reminder::AtDateTime { at });
    let far = date(9999, 12, 31).at(23, 59, 59, 0);
    assert!(reminders::upcoming(&tasks, &[], after, far, &options, 0).is_empty());
    let alarms = reminders::upcoming(&tasks, &[], after, far, &options, 3);
    assert_eq!(alarms.len(), 3);
    assert_eq!(alarms[0].task_id, "a");
    assert_eq!(alarms[0].reason, Reason::DateTime);
    assert_eq!(alarms[1].task_id, "b");
    assert_eq!(alarms[2].at, day.at(8, 1, 0, 0));
    assert_eq!(
        reminders::due(&tasks, &[], after, at, &options),
        alarms[..2]
    );
}

#[test]
fn defers_once_and_resumes_the_original_cadence() {
    let evening = date(2027, 1, 3);
    let morning = date(2027, 1, 4);
    let after = evening.at(21, 59, 0, 0);
    let at = evening.at(22, 0, 0, 0);
    let end = morning.at(7, 0, 0, 0);
    let until = morning.at(7, 30, 0, 0);
    let tasks = [task("one", at, 15)];
    let options = Options {
        quiet_hours: Some(QuietHours {
            start: time(22, 0, 0, 0),
            end: time(7, 0, 0, 0),
        }),
        ..Options::default()
    };
    let asleep = morning.at(2, 0, 0, 0);
    assert_eq!(reminders::next(&tasks, &[], asleep, 1, &options), Some(end));
    assert!(reminders::due(&tasks, &[], after, asleep, &options).is_empty());
    let ordinary = reminders::upcoming(&tasks, &[], asleep, until, &options, 3);
    assert_eq!(ordinary.len(), 3);
    assert_eq!(ordinary[0].at, end);
    assert_eq!(
        reminders::due(&tasks, &[], after, end, &options),
        ordinary[..1]
    );
    let snoozes = [Snooze {
        task_id: "one".into(),
        until: morning.at(6, 54, 0, 0),
    }];
    let alarms = reminders::upcoming(&tasks, &snoozes, after, until, &options, 3);
    assert_eq!(alarms[0].at, end);
    assert_eq!(alarms[0].reason, Reason::Snooze);
    assert_eq!(alarms[1].at, morning.at(7, 15, 0, 0));
    assert_eq!(alarms[1..], ordinary[1..]);
    assert_eq!(
        reminders::due(&tasks, &snoozes, after, end, &options),
        alarms[..1]
    );
}

#[test]
fn rolling_moves_only_the_anchor_by_due_displacement() {
    let day = date(2027, 1, 31);
    let at = day.at(8, 0, 0, 0);
    let mut one = task("one", at, 20);
    one.due = Some(Due::day(day));
    one.recurrence = Some(Recurrence::new("FREQ=MONTHLY", false).expect("monthly"));
    let next = one.roll(2, at).expect("next occurrence");
    assert_eq!(
        next.reminders,
        [Reminder::Interval {
            at: date(2027, 2, 28).at(8, 0, 0, 0),
            minutes: 20
        }]
    );
}

#[test]
fn off_grid_snooze_skips_ticks_without_shifting_them() {
    let day = date(2027, 1, 3);
    let at = day.at(8, 0, 0, 0);
    let tasks = [task("one", at, 10)];
    let options = Options::default();
    let retry = day.at(8, 27, 0, 0);
    let snoozes = [Snooze {
        task_id: "one".into(),
        until: retry,
    }];
    assert!(reminders::due(&tasks, &snoozes, at, day.at(8, 26, 59, 0), &options).is_empty());
    assert_eq!(
        reminders::next(&tasks, &snoozes, at, 1, &options),
        Some(retry)
    );
    let end = day.at(8, 30, 0, 0);
    let alarms = reminders::upcoming(&tasks, &snoozes, at, end, &options, 3);
    assert_eq!(alarms.len(), 2);
    assert_eq!(alarms[0].reason, Reason::Snooze);
    assert_eq!(alarms[0].at, retry);
    assert_eq!(alarms[1].at, end);
    assert_eq!(
        reminders::due(&tasks, &snoozes, at, end, &options),
        alarms[..1]
    );
    assert_eq!(
        reminders::due(&tasks, &snoozes, retry, end, &options),
        alarms[1..]
    );
}
