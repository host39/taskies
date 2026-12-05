//! Tool arguments, parsed from the JSON an MCP client sends.

use jiff::civil::{Date, Time};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use taskies_domain::Due;

use crate::shared::errors::{DomainError, DomainResult};

/// Tells an absent field (`None`) from an explicit `null` (`Some(None)`).
fn nullable<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

pub fn parse<T: serde::de::DeserializeOwned>(arguments: Value) -> DomainResult<T> {
    let arguments = if arguments.is_null() {
        Value::Object(serde_json::Map::new())
    } else {
        arguments
    };
    serde_json::from_value(arguments)
        .map_err(|error| DomainError::validation(format!("Invalid arguments: {error}.")))
}

/// Reads `YYYY-MM-DD`, with an optional `THH:MM[:SS]` (or a space instead of `T`).
pub fn due(field: &str, value: &str) -> DomainResult<Due> {
    let wrong = || {
        DomainError::validation(format!(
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
pub fn nullable_due(
    field: &str,
    value: Option<Option<String>>,
) -> DomainResult<Option<Option<Due>>> {
    match value {
        None => Ok(None),
        Some(None) => Ok(Some(None)),
        Some(Some(text)) => Ok(Some(Some(due(field, &text)?))),
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Empty {
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Search {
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
pub struct Id {
    pub id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Add {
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Repeat {
    pub rule: String,
    #[serde(default)]
    pub from_completion: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Update {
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
    pub utc_offset_minutes: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Complete {
    pub id: String,
    #[serde(default)]
    pub forever: bool,
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Upcoming {
    #[serde(default)]
    pub days: Option<i32>,
    #[serde(default)]
    pub utc_offset_minutes: Option<i32>,
}
