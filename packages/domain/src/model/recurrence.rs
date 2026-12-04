use serde::{Deserialize, Serialize};

/// How a task repeats, as Tasks.org stores it: an iCalendar RRULE value (RFC 5545, without the
/// `RRULE:` prefix, for example `FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH`) plus whether the next date
/// counts from the completion date instead of the due date.
///
/// `rule` is kept in canonical form (`crate::recurrence::Rule`); build values with
/// `Recurrence::new` or `crate::recurrence::parse_rrule` so it always parses. See
/// `docs/recurrence.md`.
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Recurrence {
    pub rule: String,
    /// "Repeat after completion": the next date is counted from the day the task was completed
    /// (a haircut every 4 weeks) rather than from its due date (rent on the 1st).
    #[serde(default)]
    pub from_completion: bool,
}
