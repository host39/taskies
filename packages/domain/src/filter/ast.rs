use jiff::civil::Date;
use serde::{Deserialize, Serialize};

/// One filter query as a tree. `parse` builds it from text and `print` turns it back into
/// canonical text, so a visual builder can produce and edit the same value.
///
/// Serialized as tagged camelCase JSON: `{ "kind": "and", "filters": [...] }`,
/// `{ "kind": "project", "name": "Work", "subprojects": false }`, `{ "kind": "today" }`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Filter {
    /// Every task (still subject to the completed rule, see `crate::filter`).
    All,
    /// Every filter matches (`a & b`). An empty list matches every task.
    And { filters: Vec<Filter> },
    /// At least one filter matches (`a | b`). An empty list matches nothing.
    Or { filters: Vec<Filter> },
    /// The filter does not match (`!a`).
    Not { filter: Box<Filter> },
    /// Due today.
    Today,
    /// Due tomorrow.
    Tomorrow,
    /// Due yesterday.
    Yesterday,
    /// Open and due before today, or today at a time before now.
    Overdue,
    /// No due date.
    NoDate,
    /// Any due date.
    HasDate,
    /// Due today through `days` days ahead (`next 7 days`, `7 days`).
    NextDays { days: u32 },
    /// Due Monday through Sunday of the current week.
    ThisWeek,
    /// Due Monday through Sunday of the next week.
    NextWeek,
    /// Due in the current calendar month.
    ThisMonth,
    /// Due on the date (`due: 2026-12-24`).
    Due { date: DateRef },
    /// Due before the date, exclusive (`due before: today`).
    DueBefore { date: DateRef },
    /// Due after the date, exclusive (`due after: +7 days`).
    DueAfter { date: DateRef },
    /// Created on a local date before this one.
    CreatedBefore { date: DateRef },
    /// Created on a local date after this one.
    CreatedAfter { date: DateRef },
    /// Last changed on a local date before this one.
    ModifiedBefore { date: DateRef },
    /// Last changed on a local date after this one.
    ModifiedAfter { date: DateRef },
    /// Priority 1 (highest) to 4 (none): `p1` .. `p4`, `no priority`.
    Priority { level: u8 },
    /// In a project with this name (`#Work`), or in it and its sub-projects (`##Work`).
    Project { name: String, subprojects: bool },
    /// In a section with this name, in any project (`/Next`).
    Section { name: String },
    /// Has a label with this name (`@home`).
    Label { name: String },
    /// No labels.
    NoLabels,
    /// At least one label.
    HasLabels,
    /// Has a parent task.
    Subtask,
    /// Has subtasks.
    Parent,
    /// Notes are not empty.
    HasNotes,
    /// Completed.
    Completed,
    /// Not completed.
    Open,
    /// Title, notes or label names contain every word (`search: milk eggs`).
    Search { text: String },
    /// Repeats. Reserved until recurrence lands (issue #6); matches nothing for now.
    Recurring,
    /// Time spent (subtasks included) is more than `minutes` (`spent over: 1h`).
    SpentOver { minutes: u32 },
    /// Time spent (subtasks included) is less than `minutes` (`spent under: 30m`).
    SpentUnder { minutes: u32 },
    /// The estimate is more than `minutes` (`estimate over: 2h`).
    EstimateOver { minutes: u32 },
    /// Has an estimate of less than `minutes` (`estimate under: 15m`).
    EstimateUnder { minutes: u32 },
    /// Has a time estimate.
    HasEstimate,
    /// No time estimate.
    NoEstimate,
    /// Time spent (subtasks included) is more than the estimate.
    OverEstimate,
}

/// A date in a filter: a fixed calendar date, or a number of days from today.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DateRef {
    /// `YYYY-MM-DD`.
    Date {
        #[cfg_attr(feature = "ts", ts(type = "string"))]
        date: Date,
    },
    /// Days from today: 0 is `today`, 1 `tomorrow`, -1 `yesterday`, 7 `+7 days`.
    Relative { days: i32 },
}

impl DateRef {
    pub fn resolve(self, today: Date) -> Date {
        match self {
            Self::Date { date } => date,
            Self::Relative { days } => today.saturating_add(jiff::Span::new().days(days)),
        }
    }
}

impl Filter {
    /// True when the filter, at any depth, names `completed`. Queries that never do leave
    /// completed tasks out.
    pub fn mentions_completed(&self) -> bool {
        match self {
            Self::Completed => true,
            Self::And { filters } | Self::Or { filters } => {
                filters.iter().any(Self::mentions_completed)
            }
            Self::Not { filter } => filter.mentions_completed(),
            _ => false,
        }
    }
}
