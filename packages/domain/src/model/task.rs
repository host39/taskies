use serde::{Deserialize, Serialize};

use crate::model::{Due, Link, Recurrence, Reminder, ReminderMode, Timestamp};

/// A task. `#[serde(default)]` marks the fields a record may leave out.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub project_id: String,
    /// The section within the project, if any.
    #[serde(default)]
    pub section_id: Option<String>,
    /// The parent task for a subtask. A subtask is always in its parent's project and section.
    #[serde(default)]
    pub parent_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub due: Option<Due>,
    /// Start date ("hide until"): the task is not meant to be worked on before it.
    /// It moves with the due date when a recurring task repeats.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    #[serde(default)]
    pub start: Option<Due>,
    /// How the task repeats; absent for a one-off task. A recurring task always has a due date.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    #[serde(default)]
    pub recurrence: Option<Recurrence>,
    /// 1 (highest) to 4 (none), written p1 to p4 in quick-add.
    #[serde(default = "crate::model::task::no_priority")]
    pub priority: u8,
    /// Label ids.
    #[serde(default)]
    pub labels: Vec<String>,
    /// When the task reminds the user (scheduled by the reminders step, #7).
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<Reminder>>"))]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reminders: Vec<Reminder>,
    /// How its reminders ring.
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<ReminderMode>"))]
    #[serde(default, skip_serializing_if = "ReminderMode::is_once")]
    pub reminder_mode: ReminderMode,
    /// How long the task should take, in minutes (time tracking, #17); absent when not set.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimate_minutes: Option<u32>,
    /// When the task was completed; absent while it is open.
    #[cfg_attr(feature = "ts", ts(type = "number | null"))]
    #[serde(default)]
    pub completed_at: Option<Timestamp>,
    /// Position within its project, ascending.
    #[serde(default)]
    pub order: f64,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub created_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    // Optional references. Connections and sessions stay on the device.
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<Link>>"))]
    #[serde(
        default,
        with = "crate::model::link",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub links: Vec<Link>,
}

/// Priority 4 means none.
pub const NO_PRIORITY: u8 = 4;

pub(crate) fn no_priority() -> u8 {
    NO_PRIORITY
}

impl Task {
    pub fn is_completed(&self) -> bool {
        self.completed_at.is_some()
    }

    pub fn is_recurring(&self) -> bool {
        self.recurrence.is_some()
    }
}
