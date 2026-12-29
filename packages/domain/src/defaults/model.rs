//! The stored form of task defaults: one `TaskDefaults` for the app (global) and an optional one
//! on each project.

use jiff::ToSpan;
use jiff::civil::{Date, Time};
use serde::{Deserialize, Serialize};

use crate::commands::{MAX_NOTES, clean_reminders};
use crate::error::DomainError;
use crate::model::{NO_PRIORITY, Recurrence, Reminder, ReminderMode};

/// Largest "in N days" or "N days before due" a default may use.
pub const MAX_DAYS: u16 = 3_650;

/// A default due date, relative to the day the task is created.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum DueDefault {
    None,
    Today,
    Tomorrow,
    /// The day after tomorrow.
    DayAfter,
    /// Seven days from today.
    NextWeek,
    InDays {
        days: u16,
    },
}

/// A default start (hide until) date: relative to today, or to the new task's due date.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum StartDefault {
    None,
    Today,
    Tomorrow,
    DayAfter,
    NextWeek,
    InDays {
        days: u16,
    },
    /// The due date.
    DueDate,
    /// The due date and time.
    DueTime,
    /// `days` before the due date (1 for a day before, 7 for a week before).
    BeforeDue {
        days: u16,
    },
}

/// A default time of day.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum TimeDefault {
    /// All day.
    None,
    At {
        /// `HH:MM:SS`.
        #[cfg_attr(feature = "ts", ts(type = "string"))]
        time: Time,
    },
}

/// A default recurrence and whether it repeats from the due date or the completion.
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum RepeatDefault {
    None,
    Every { recurrence: Recurrence },
}

/// Defaults for new tasks. Every field is optional: an absent field falls through to the next
/// level (a project's defaults, then the global ones, then the app's own, `TaskDefaults::app`),
/// so "Reset to app defaults" is `TaskDefaults::default()`. Fields that can be switched off have
/// an explicit `None` variant, which a project uses to turn off a global default.
///
/// Changing defaults never changes existing tasks: they are read only when a task is created.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TaskDefaults {
    /// The project new tasks go to (global defaults only; a project's own is ignored).
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// A section of that project.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section_id: Option<String>,
    /// Label ids. Labels add up across levels.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    /// 1 (highest) to 4 (none).
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<StartDefault>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_time: Option<TimeDefault>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<DueDefault>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_time: Option<TimeDefault>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recurrence: Option<RepeatDefault>,
    /// A notes template.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminders: Option<Vec<Reminder>>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_mode: Option<ReminderMode>,
}

fn check_days(field: &'static str, days: u16) -> Result<(), DomainError> {
    if days > MAX_DAYS {
        return Err(DomainError::invalid(
            field,
            format!("must be at most {MAX_DAYS} days"),
        ));
    }
    Ok(())
}

impl TaskDefaults {
    /// The app's own defaults, what every absent field means: no project (the Inbox), no labels,
    /// no priority, no dates, no repeat, empty notes, and no reminders (ringing once when
    /// some are added).
    pub fn app() -> Self {
        Self {
            project_id: None,
            section_id: None,
            labels: Some(Vec::new()),
            priority: Some(NO_PRIORITY),
            start: Some(StartDefault::None),
            start_time: Some(TimeDefault::None),
            due: Some(DueDefault::None),
            due_time: Some(TimeDefault::None),
            recurrence: Some(RepeatDefault::None),
            notes: Some(String::new()),
            reminders: Some(Vec::new()),
            reminder_mode: Some(ReminderMode::Once),
        }
    }

    /// Checks every field and puts the recurrence in canonical form.
    pub fn clean(self) -> Result<Self, DomainError> {
        let mut next = self;
        if let Some(priority) = next.priority
            && !(1..=NO_PRIORITY).contains(&priority)
        {
            return Err(DomainError::invalid("priority", "must be 1, 2, 3 or 4"));
        }
        if let Some(DueDefault::InDays { days }) = next.due {
            check_days("due", days)?;
        }
        if let Some(StartDefault::InDays { days } | StartDefault::BeforeDue { days }) = next.start {
            check_days("start", days)?;
        }
        if let Some(RepeatDefault::Every { recurrence }) = next.recurrence {
            next.recurrence = Some(RepeatDefault::Every {
                recurrence: Recurrence::new(&recurrence.rule, recurrence.from_completion)?,
            });
        }
        if let Some(notes) = &next.notes
            && notes.chars().count() > MAX_NOTES
        {
            return Err(DomainError::invalid(
                "notes",
                format!("must be at most {MAX_NOTES} characters"),
            ));
        }
        if let Some(reminders) = next.reminders {
            if reminders
                .iter()
                .any(|r| matches!(r, Reminder::AtDateTime { .. } | Reminder::Interval { .. }))
            {
                return Err(DomainError::invalid(
                    "reminders",
                    "a specific date and time belongs to one task",
                ));
            }
            next.reminders = Some(clean_reminders(reminders)?);
        }
        if let Some(labels) = next.labels {
            let mut seen = std::collections::HashSet::new();
            next.labels = Some(
                labels
                    .into_iter()
                    .filter(|label| !label.is_empty() && seen.insert(label.clone()))
                    .collect(),
            );
        }
        next.project_id = next.project_id.filter(|id| !id.is_empty());
        next.section_id = next.section_id.filter(|id| !id.is_empty());
        Ok(next)
    }
}

/// `days` after `today`, kept within the calendar.
pub(crate) fn plus(today: Date, days: i64) -> Date {
    today.checked_add(days.days()).unwrap_or(today)
}

impl DueDefault {
    /// The date this default gives on `today`; `None` for no due date.
    pub fn date(self, today: Date) -> Option<Date> {
        match self {
            Self::None => None,
            Self::Today => Some(today),
            Self::Tomorrow => Some(plus(today, 1)),
            Self::DayAfter => Some(plus(today, 2)),
            Self::NextWeek => Some(plus(today, 7)),
            Self::InDays { days } => Some(plus(today, i64::from(days))),
        }
    }
}

impl TimeDefault {
    pub fn time(self) -> Option<Time> {
        match self {
            Self::None => None,
            Self::At { time } => Some(time),
        }
    }
}
