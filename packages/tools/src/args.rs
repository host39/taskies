//! Tool arguments, parsed from the JSON an MCP client sends.

use jiff::civil::{Date, Time};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use taskies_domain::commands::MAX_NOTES;
use taskies_domain::filter::MAX_QUERY;
use taskies_domain::time::MAX_NOTE;
use taskies_domain::{Due, Reminder, ReminderMode};

use crate::error::ToolError;

/// Tells an absent field (`None`) from an explicit `null` (`Some(None)`).
fn nullable<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

pub(crate) fn parse<T: serde::de::DeserializeOwned>(arguments: Value) -> Result<T, ToolError> {
    let arguments = if arguments.is_null() {
        Value::Object(serde_json::Map::new())
    } else {
        arguments
    };
    check_strings(&arguments, "arguments", 0)?;
    serde_json::from_value(arguments)
        .map_err(|error| ToolError::validation(format!("Invalid arguments: {error}.")))
}

/// Keep validation shared by both hosted tools and tools that use the local store.
/// Plain text names, references and quick-add syntax fit within the filter text allowance.
/// Notes retain the larger allowance used by the task editor.
fn check_strings(value: &Value, field: &str, depth: usize) -> Result<(), ToolError> {
    const MAX_ARGUMENT_DEPTH: usize = 8;
    if depth > MAX_ARGUMENT_DEPTH {
        return Err(ToolError::validation(
            "Tool arguments are nested too deeply.",
        ));
    }
    match value {
        Value::String(text) => {
            let limit = match field {
                "notes" => MAX_NOTES,
                "note" => MAX_NOTE,
                _ => MAX_QUERY,
            };
            if text.chars().nth(limit).is_some() {
                return Err(ToolError::validation(format!(
                    "This value must be at most {limit} characters."
                ))
                .with_field(field));
            }
        }
        Value::Array(values) => {
            for value in values {
                check_strings(value, field, depth + 1)?;
            }
        }
        Value::Object(fields) => {
            for (name, value) in fields {
                if name.chars().nth(64).is_some() {
                    return Err(ToolError::validation(
                        "Tool argument names may have up to 64 characters.",
                    ));
                }
                check_strings(value, name, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Reads `YYYY-MM-DD`, with an optional `THH:MM[:SS]` (or a space instead of `T`).
pub(crate) fn due(field: &str, value: &str) -> Result<Due, ToolError> {
    let wrong = || {
        ToolError::validation(format!(
            "{field} must be YYYY-MM-DD, optionally with a time: YYYY-MM-DDTHH:MM."
        ))
        .with_field(field)
    };
    let value = value.trim();
    let (day, time) = match value.split_once(['T', ' ']) {
        Some((day, time)) => (day, Some(time)),
        None => (value, None),
    };
    let date: Date = day.parse().map_err(|_| wrong())?;
    match time {
        None => Ok(Due::day(date)),
        Some(time) => {
            let time: Time = time.trim().parse().map_err(|_| wrong())?;
            Ok(Due::at(date, time))
        }
    }
}

/// `Some(None)` clears, `Some(Some(due))` sets.
pub(crate) fn nullable_due(
    field: &str,
    value: Option<Option<String>>,
) -> Result<Option<Option<Due>>, ToolError> {
    match value {
        None => Ok(None),
        Some(None) => Ok(Some(None)),
        Some(Some(text)) => Ok(Some(Some(due(field, &text)?))),
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Empty {
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Search {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Id {
    pub id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Add {
    pub text: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub section_id: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub due: Option<String>,
    #[serde(default)]
    pub priority: Option<u8>,
    #[serde(default)]
    pub labels: Option<Vec<String>>,
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Repeat {
    pub rule: String,
    #[serde(default)]
    pub from_completion: bool,
}

/// The changes of `update_task`, and of `update_tasks` for each of its tasks.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Update {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub due: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub start: Option<Option<String>>,
    #[serde(default)]
    pub priority: Option<u8>,
    #[serde(default)]
    pub labels: Option<Vec<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub estimate_minutes: Option<Option<u32>>,
    #[serde(default, deserialize_with = "nullable")]
    pub recurrence: Option<Option<Repeat>>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub section_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub parent_id: Option<Option<String>>,
    #[serde(default)]
    pub reminders: Option<Vec<Reminder>>,
    #[serde(default)]
    pub reminder_mode: Option<ReminderMode>,
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}

/// `update_tasks`: the same changes for each task of `ids`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Bulk {
    pub ids: Vec<String>,
    #[serde(flatten)]
    pub changes: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NewProject {
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditProject {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub parent_id: Option<Option<String>>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub order: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NewSection {
    pub project_id: String,
    pub name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditSection {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub order: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NewLabel {
    pub name: String,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditLabel {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NewFilter {
    pub name: String,
    pub query: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub favorite: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditFilter {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub favorite: Option<bool>,
}

/// An optional task, to narrow a list to one task.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OfTask {
    #[serde(default)]
    pub task_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NewEntry {
    pub task_id: String,
    pub start: String,
    #[serde(default)]
    pub end: Option<String>,
    #[serde(default)]
    pub minutes: Option<u32>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TaskId {
    pub task_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Complete {
    pub id: String,
    #[serde(default)]
    pub forever: bool,
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Upcoming {
    #[serde(default)]
    pub days: Option<i32>,
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}
