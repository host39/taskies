use jiff::civil::{Date, Time};
use serde::{Deserialize, Serialize};

/// When a task is due: a calendar date, and optionally a wall-clock time.
///
/// Both are floating (no time zone), like due dates in Tasks.org and CalDAV `DUE;VALUE=DATE`:
/// a task due at 09:00 is due at 09:00 wherever the user is.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Due {
    /// `YYYY-MM-DD`.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub date: Date,
    /// `HH:MM:SS`, or absent for an all-day task.
    #[cfg_attr(feature = "ts", ts(type = "string | null"))]
    #[serde(default)]
    pub time: Option<Time>,
}

impl Due {
    pub fn day(date: Date) -> Self {
        Self { date, time: None }
    }

    pub fn at(date: Date, time: Time) -> Self {
        Self {
            date,
            time: Some(time),
        }
    }

    /// True when the task is due before `today`, or today at a time before `now`.
    pub fn is_overdue(&self, today: Date, now: Time) -> bool {
        match self.time {
            Some(time) => (self.date, time) < (today, now),
            None => self.date < today,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::civil::{date, time};

    #[test]
    fn serializes_as_iso_strings() {
        let due = Due::at(date(2026, 12, 4), time(9, 0, 0, 0));
        let json = serde_json::to_value(due).expect("serializes");
        assert_eq!(
            json,
            serde_json::json!({ "date": "2026-12-04", "time": "09:00:00" })
        );
        let back: Due = serde_json::from_value(json).expect("parses");
        assert_eq!(back, due);
    }

    #[test]
    fn all_day_task_is_overdue_only_after_its_day() {
        let due = Due::day(date(2026, 12, 4));
        assert!(!due.is_overdue(date(2026, 12, 4), time(23, 59, 0, 0)));
        assert!(due.is_overdue(date(2026, 12, 5), time(0, 0, 0, 0)));
    }

    #[test]
    fn timed_task_is_overdue_after_its_time() {
        let due = Due::at(date(2026, 12, 4), time(9, 0, 0, 0));
        assert!(!due.is_overdue(date(2026, 12, 4), time(8, 59, 0, 0)));
        assert!(due.is_overdue(date(2026, 12, 4), time(9, 0, 1, 0)));
    }
}
