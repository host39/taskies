use super::*;

fn overnight() -> Options {
    serde_json::from_str(
        r#"{"time":"22:30:00","quietHours":{"start":"22:00:00","end":"07:00:00"}}"#,
    )
    .expect("valid")
}

#[test]
fn absent_equal_and_malformed_settings_keep_reminders_enabled() {
    for value in [
        "{}",
        r#"{"quietHours":null}"#,
        r#"{"quietHours":true}"#,
        r#"{"quietHours":{"start":"22:00:00","end":"25:00:00"}}"#,
        r#"{"quietHours":{"start":"22:00:00","end":"22:00:00"}}"#,
    ] {
        let options: Options = serde_json::from_str(value).expect("otherwise usable settings");
        assert!(options.quiet_windows(at(1, 0, 0), at(3, 0, 0)).is_empty());
        assert_eq!(options.quiet_until(at(2, 22, 0)), None);
    }
}

#[test]
fn windows_use_local_dates_even_across_dst_changes() {
    let options = overnight();
    for day in [date(2026, 3, 8), date(2026, 11, 1)] {
        let previous = day.yesterday().expect("previous day");
        let morning = day.at(7, 0, 0, 0);
        let start = previous.at(22, 0, 0, 0);
        assert_eq!(options.quiet_until(previous.at(21, 59, 59, 0)), None);
        assert_eq!(options.quiet_until(start), Some(morning));
        assert_eq!(options.quiet_until(day.at(1, 30, 0, 0)), Some(morning));
        assert_eq!(options.quiet_until(morning), None);
        assert_eq!(
            options.quiet_windows(day.at(3, 0, 0, 0), day.at(22, 0, 0, 0)),
            [
                QuietWindow {
                    start,
                    end: morning
                },
                QuietWindow {
                    start: day.at(22, 0, 0, 0),
                    end: day.tomorrow().expect("tomorrow").at(7, 0, 0, 0)
                },
            ]
        );
    }
}

#[test]
fn rechecking_mid_window_delivers_the_latest_per_task_once_at_the_end() {
    let options = overnight();
    let tasks = [task(
        "one",
        Some(Due::day(date(2026, 12, 10))),
        vec![
            Reminder::AtDue,
            Reminder::BeforeDue { minutes: 30 },
            Reminder::Overdue,
        ],
    )];
    let after = at(11, 2, 0);
    let last = at(10, 21, 59);
    let end = at(11, 7, 0);
    assert_eq!(
        first(&Reminder::AtDue, None, tasks[0].due.as_ref(), &options),
        Some(end)
    );
    assert_eq!(next(&tasks, &[], after, 1, &options), Some(end));
    assert!(upcoming(&tasks, &[], after, at(11, 6, 59), &options, 2).is_empty());
    assert!(due(&tasks, &[], last, at(11, 6, 59), &options).is_empty());
    assert_eq!(
        ids(&due(&tasks, &[], last, end, &options)),
        [("one", end, Reason::Due)]
    );
    assert!(due(&tasks, &[], end, at(11, 7, 1), &options).is_empty());
    assert_eq!(
        ids(&upcoming(&tasks, &[], after, at(13, 8, 0), &options, 2)),
        [
            ("one", end, Reason::Due),
            ("one", at(12, 7, 0), Reason::Overdue)
        ]
    );
}

#[test]
fn a_daytime_window_preserves_snooze_precedence_and_missed_alarms() {
    let options: Options =
        serde_json::from_str(r#"{"quietHours":{"start":"09:00:00","end":"12:30:00"}}"#)
            .expect("valid");
    let tasks = [task(
        "one",
        Some(Due::at(date(2026, 12, 10), time(12, 0, 0, 0))),
        vec![Reminder::AtDue],
    )];
    let snoozes = [snooze("one", at(10, 9, 0), 15).expect("snooze")];
    let after = at(10, 10, 0);
    let end = at(10, 12, 30);
    assert_eq!(next(&tasks, &snoozes, after, 1, &options), Some(end));
    assert_eq!(
        ids(&due(&tasks, &snoozes, at(10, 8, 59), end, &options)),
        [("one", end, Reason::Snooze)]
    );
    assert_eq!(
        ids(&upcoming(&tasks, &snoozes, after, end, &options, 2)),
        [("one", end, Reason::Snooze)]
    );
    assert!(due(&tasks, &[], at(10, 8, 0), at(11, 10, 0), &options).is_empty());
    assert_eq!(
        ids(&due(&tasks, &[], at(10, 8, 0), at(11, 12, 30), &options)),
        [("one", end, Reason::Due)]
    );
}

#[test]
fn completing_an_occurrence_during_quiet_hours_cancels_the_deferred_alarm() {
    let options = overnight();
    let mut daily = task(
        "daily",
        Some(Due::day(date(2026, 12, 10))),
        vec![Reminder::AtDue],
    );
    daily.recurrence = Some(crate::Recurrence::new("FREQ=DAILY", false).expect("daily"));
    let rolled = crate::tree::complete(&[daily], "daily", 50, at(10, 23, 0)).expect("completed");
    assert!(due(&rolled.changed, &[], at(10, 21, 0), at(11, 7, 0), &options).is_empty());
    assert_eq!(
        next(&rolled.changed, &[], at(10, 23, 0), 2, &options),
        Some(at(12, 7, 0))
    );
}

#[test]
fn enabling_quiet_hours_after_delivery_does_not_replay_checked_alarms() {
    let tasks = [task(
        "one",
        Some(Due::day(date(2026, 12, 10))),
        vec![Reminder::AtDue],
    )];
    let last = at(10, 22, 30);
    let morning = at(11, 7, 0);
    assert!(due(&tasks, &[], last, morning, &overnight()).is_empty());
    assert!(due(&tasks, &[], at(11, 1, 0), morning, &overnight()).is_empty());
}
