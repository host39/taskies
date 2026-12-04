use serde::{Deserialize, Serialize};

/// When a task reminds the user, as in Tasks.org's reminder list. Stored as plain data for now;
/// the reminders step (#7) schedules them.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Reminder {
    /// At the start date (and time).
    AtStart,
    /// At the due date and time (at the default reminder time for an all-day task).
    AtDue,
    /// `minutes` before the due date and time.
    BeforeDue { minutes: u32 },
    /// Repeatedly while the task is overdue.
    Overdue,
}

/// How a reminder rings (Tasks.org's "Default ring mode").
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum ReminderMode {
    /// One notification.
    #[default]
    Once,
    /// Rings five times.
    FiveTimes,
    /// Rings until dismissed.
    Nonstop,
}

impl ReminderMode {
    pub fn is_once(&self) -> bool {
        *self == Self::Once
    }
}

/// Longest "before due" offset: 30 days, in minutes.
pub const MAX_BEFORE: u32 = 30 * 24 * 60;
