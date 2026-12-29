use jiff::civil::{DateTime, date, time};
use serde_json::json;
use taskies_domain::reminders::{DEFAULT_TIME, SnoozeChoice, SnoozeTarget, snooze_target};

#[test]
fn short_choices_return_elapsed_minutes_across_clock_changes() {
    for now in [
        date(2027, 3, 14).at(1, 55, 0, 0),
        date(2027, 11, 7).at(1, 55, 0, 0),
    ] {
        for (kind, minutes) in [("fifteenMinutes", 15), ("oneHour", 60)] {
            let choice = serde_json::from_value(json!({"kind":kind})).expect("duration");
            let target = snooze_target(choice, now, DEFAULT_TIME).expect("elapsed target");
            assert_eq!(target, SnoozeTarget::Elapsed { minutes });
            assert_eq!(
                serde_json::to_value(target).expect("target"),
                json!({"kind":"elapsed","minutes":minutes})
            );
        }
    }
}

#[test]
fn tomorrow_uses_the_configured_time_after_rollover() {
    let reminder_time = time(7, 45, 30, 0);
    for (today, tomorrow) in [
        (date(2027, 12, 31), date(2028, 1, 1)),
        (date(2028, 2, 28), date(2028, 2, 29)),
        (date(2028, 2, 29), date(2028, 3, 1)),
    ] {
        let target = snooze_target(
            SnoozeChoice::Tomorrow,
            today.at(23, 59, 59, 0),
            reminder_time,
        );
        assert_eq!(
            target,
            Some(SnoozeTarget::Local {
                at: tomorrow.to_datetime(reminder_time)
            })
        );
    }
    assert_eq!(
        snooze_target(SnoozeChoice::Tomorrow, DateTime::MAX, reminder_time),
        None
    );
}

#[test]
fn custom_requires_a_strictly_future_civil_time() {
    let now = date(2027, 1, 3).at(8, 30, 0, 0);
    let at = "2027-01-03T08:30:01";
    let choice = serde_json::from_value(json!({"kind":"custom","at":at})).expect("local choice");
    let target = snooze_target(choice, now, DEFAULT_TIME).expect("future local target");
    assert_eq!(
        serde_json::to_value(target).expect("target"),
        json!({"kind":"local","at":at})
    );
    for at in [
        now,
        date(2027, 1, 2).at(23, 59, 59, 0),
        now.date().at(8, 31, 0, 1),
    ] {
        assert_eq!(
            snooze_target(SnoozeChoice::Custom { at }, now, DEFAULT_TIME),
            None
        );
    }
}

#[test]
fn rejects_malformed_or_zoned_custom_times() {
    for at in [
        "0000-01-01T10:00:00",
        "2027-02-29T10:00:00",
        "2027-01-03",
        "2027-01-03T10:00",
        "2027-01-03T10:00:60",
        "2027-01-03T10:00:00.500",
        "2027-01-03T10:00:00Z",
        "2027-01-03T10:00:00-05:00",
        "2027-01-03T10:00:00[Europe/Berlin]",
    ] {
        let input = json!({"kind":"custom","at":at});
        assert!(
            serde_json::from_value::<SnoozeChoice>(input).is_err(),
            "{at}"
        );
    }
    for input in [
        json!({"kind":"custom"}),
        json!({"kind":"custom","at":"2027-01-03T10:00:00","minutes":1}),
        json!({"kind":"elapsed","minutes":1}),
    ] {
        assert!(serde_json::from_value::<SnoozeChoice>(input).is_err());
    }
}
