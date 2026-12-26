use jiff::civil::Date;
use serde_json::{Value, json};
use std::fmt;
use taskies_domain::model::{Due, Task};

use crate::{DomainError, DomainResult};

pub enum PlanningFields {
    Schedule {
        start: Option<String>,
        due: Option<String>,
    },
    Priority(u8),
}

impl fmt::Debug for PlanningFields {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Schedule { .. } => formatter.write_str("Schedule { .. }"),
            Self::Priority(_) => formatter.write_str("Priority(..)"),
        }
    }
}

pub struct PairedPlanningEdit {
    pub id: String,
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    pub fields: PlanningFields,
}

impl fmt::Debug for PairedPlanningEdit {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedPlanningEdit")
            .field("base", &self.base)
            .field("fields", &self.fields)
            .finish_non_exhaustive()
    }
}

pub(super) fn apply_planning(
    task: &Task,
    fields: PlanningFields,
    data: &mut serde_json::Map<String, Value>,
) -> DomainResult<bool> {
    match fields {
        PlanningFields::Priority(priority) => {
            if !(1..=3).contains(&priority) || !(1..=3).contains(&task.priority) {
                return Err(unavailable("No Priority stays in Taskies."));
            }
            if task.priority == priority {
                return Ok(false);
            }
            data.insert("priority".into(), json!(priority));
        }
        PlanningFields::Schedule { start, due } => {
            if task.recurrence.is_some()
                || [task.start, task.due]
                    .into_iter()
                    .flatten()
                    .any(|date| date.time.is_some())
            {
                return Err(unavailable("Timed or recurring dates stay in Taskies."));
            }
            let start = start.as_deref().map(date).transpose()?;
            let due = due.as_deref().map(date).transpose()?;
            if matches!((start, due), (Some(start), Some(due)) if start > due) {
                return Err(DomainError::validation(
                    "The start date must be on or before the due date.",
                ));
            }
            if start == task.start && due == task.due {
                return Ok(false);
            }
            data.insert("start".into(), json!(start));
            data.insert("due".into(), json!(due));
        }
    }
    Ok(true)
}

fn date(raw: &str) -> DomainResult<Due> {
    let bad =
        || DomainError::validation("Use date-only planning values in years 0001 through 9999.");
    let date = raw.parse::<Date>().map_err(|_| bad())?;
    if !(1..=9999).contains(&date.year()) || raw != date.to_string() {
        return Err(bad());
    }
    Ok(Due::day(date))
}

fn unavailable(message: &str) -> DomainError {
    DomainError::business_rule(message, "PLANNING_SYNC_UNAVAILABLE")
}
