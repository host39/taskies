use super::*;
use jiff::civil::date;
use serde_json::json;

fn january(day: i8) -> Date {
    date(2026, 1, day)
}

fn daily() -> HabitSchedule {
    HabitSchedule {
        starts: january(5), // Monday
        cadence: HabitCadence::Daily,
        days: vec![],
        target: 1,
        per_day: 1,
        interval: None,
        rule: "FREQ=DAILY".into(),
    }
}

fn weekly(day: i8, target: u8, per_day: u8) -> HabitSchedule {
    HabitSchedule {
        starts: january(day),
        cadence: HabitCadence::Weekly,
        target,
        per_day,
        rule: "FREQ=WEEKLY".into(),
        ..daily()
    }
}

fn next(schedules: &[HabitSchedule], events: &[i8], today: i8) -> HabitPlan {
    let completed = events.iter().copied().map(january).collect::<Vec<_>>();
    plan(schedules, &completed, january(today))
        .expect("valid")
        .expect("due")
}

#[test]
fn daily_starts_without_backlog_and_counts_each_event() {
    let schedules = [HabitSchedule {
        per_day: 3,
        ..daily()
    }];
    assert_eq!(next(&schedules, &[], 1).date, january(5));
    assert_eq!(
        next(&schedules, &[8, 8], 8),
        HabitPlan {
            date: january(8),
            rule: "FREQ=DAILY".into(),
            remaining: 1,
        }
    );
    assert_eq!(next(&schedules, &[8, 8, 8, 8], 8).date, january(9));
}

#[test]
fn intervals_restart_at_each_revision() {
    let alternate = HabitSchedule {
        cadence: HabitCadence::Alternate,
        rule: "FREQ=DAILY;INTERVAL=2".into(),
        ..daily()
    };
    let custom = HabitSchedule {
        starts: january(8),
        cadence: HabitCadence::Custom,
        interval: Some(3),
        rule: "FREQ=DAILY;INTERVAL=3".into(),
        ..daily()
    };
    let schedules = [alternate, custom];
    assert_eq!(next(&schedules, &[], 6).date, january(7));
    let revised = next(&schedules, &[7], 7);
    assert_eq!(revised.date, january(8));
    assert_eq!(revised.rule, "FREQ=DAILY;INTERVAL=3");
    assert_eq!(next(&schedules, &[], 10).date, january(11));
}

#[test]
fn longest_interval_includes_day_365() {
    let schedules = [HabitSchedule {
        cadence: HabitCadence::Custom,
        interval: Some(365),
        rule: "FREQ=DAILY;INTERVAL=365".into(),
        ..daily()
    }];
    assert_eq!(next(&schedules, &[5], 5).date, date(2027, 1, 5));
    assert_eq!(
        plan(&schedules, &[january(5), date(2027, 1, 5)], january(5)),
        Ok(None)
    );
}

#[test]
fn selected_days_use_sunday_zero_and_monday_first_rule() {
    let mut schedule = HabitSchedule {
        cadence: HabitCadence::Days,
        days: vec![0, 5, 1],
        rule: "FREQ=WEEKLY;BYDAY=MO,FR,SU".into(),
        ..daily()
    };
    assert_eq!(
        next(std::slice::from_ref(&schedule), &[9], 7).date,
        january(11)
    );
    schedule.rule = "FREQ=WEEKLY;BYDAY=SU,FR,MO".into();
    assert!(!schedule.valid());
    schedule.days.clear();
    schedule.rule = "FREQ=WEEKLY;BYDAY=".into();
    assert!(!schedule.valid());
}

#[test]
fn weekly_counts_distinct_finished_days_and_resets_monday() {
    let schedules = [weekly(5, 2, 2)];
    let partial = next(&schedules, &[5, 5, 5, 6], 6);
    assert_eq!(partial.date, january(6));
    assert_eq!(partial.remaining, 1);
    assert_eq!(next(&schedules, &[5, 5, 6, 6], 6).date, january(12));
}

#[test]
fn weekly_revisions_preserve_only_earned_credits() {
    let schedules = [weekly(5, 1, 2), weekly(8, 2, 1)];
    // Monday was partial. Wednesday was voluntary after Tuesday met the target.
    assert_eq!(next(&schedules, &[5, 6, 6, 7, 7], 8).date, january(8));
    assert_eq!(next(&schedules, &[6, 6, 8], 9).date, january(12));
    let interrupted = [
        weekly(5, 1, 1),
        HabitSchedule {
            starts: january(6),
            ..daily()
        },
        weekly(7, 1, 1),
    ];
    assert_eq!(next(&interrupted, &[5, 6], 7).date, january(7));
}

#[test]
fn validates_history_and_date_bounds() {
    let today = january(5);
    assert!(plan(&[], &[], today).is_err());
    assert!(plan(&[daily(), daily()], &[], today).is_err());
    assert!(plan(&[weekly(6, 2, 1), daily()], &[], today).is_err());
    assert!(plan(&vec![daily(); 3661], &[], today).is_err());
    for date in [date(1899, 12, 31), date(2101, 1, 1)] {
        assert!(plan(&[daily()], &[date], today).is_err());
        assert!(plan(&[daily()], &[], date).is_err());
        assert!(
            !HabitSchedule {
                starts: date,
                ..daily()
            }
            .valid()
        );
    }
    let last = date(2100, 12, 31);
    assert_eq!(plan(&[daily()], &[last], last), Ok(None));
}

#[test]
fn rejects_invalid_fields_and_noncanonical_rules() {
    let mut schedule = daily();
    schedule.cadence = HabitCadence::Custom;
    assert!(!schedule.valid());
    schedule.interval = Some(1);
    assert!(schedule.valid());
    for (field, invalid) in [
        ("days", json!([7])),
        ("days", json!([1, 1])),
        ("target", json!(0)),
        ("target", json!(8)),
        ("perDay", json!(0)),
        ("perDay", json!(21)),
        ("interval", json!(0)),
        ("interval", json!(366)),
        ("rule", json!("FREQ=WEEKLY")),
    ] {
        let mut value = serde_json::to_value(daily()).expect("schedule");
        value[field] = invalid;
        let entry = serde_json::from_value(value).expect("typed fields");
        assert!(plan(&[entry], &[], january(5)).is_err(), "{field}");
    }
}

#[test]
fn wire_format_rejects_null_interval_timestamps_and_extra_fields() {
    let value = json!({"starts":"2026-01-05","cadence":"daily","days":[],"target":1,"perDay":1,"rule":"FREQ=DAILY"});
    assert_eq!(serde_json::to_value(daily()).expect("schedule"), value);
    for (field, invalid) in [
        ("interval", json!(null)),
        ("starts", json!("2026-01-05T00:00:00Z")),
        ("extra", json!(true)),
    ] {
        let mut record = value.clone();
        record[field] = invalid;
        assert!(serde_json::from_value::<HabitSchedule>(record).is_err());
    }
}
