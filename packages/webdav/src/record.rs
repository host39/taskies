//! The record file: the record as the device stores it, with its kind and change time.
//!
//! ```json
//! { "taskies": 1, "kind": "tasks", "updatedAt": 1796376600000, "data": { "id": "t1", ... } }
//! ```

use serde::{Deserialize, Serialize};
use serde_json::Value;
use taskies_domain::sync::Kind;

use crate::error::WebdavError;

/// The format of the record files.
const FORMAT: u8 = 1;
/// Largest record file, in bytes (the Taskies API's limit for a record).
pub const MAX_SIZE: usize = 256 * 1024;
/// Latest `updatedAt` a file may carry, in Unix milliseconds (the end of the year 9999). A file
/// from further ahead would win every conflict for good.
const MAX_TIME: i64 = 253_402_300_799_999;

/// A record read from or written to a file.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "WebdavRecord"))]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub kind: Kind,
    pub id: String,
    #[cfg_attr(feature = "ts", ts(type = "Record<string, unknown>"))]
    pub data: Value,
    /// When the record last changed, in milliseconds: the later one wins a conflict.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordFile {
    taskies: u8,
    kind: Kind,
    updated_at: i64,
    data: Value,
}

/// The file text of a record.
pub fn encode(kind: Kind, data: &Value, updated_at: i64) -> String {
    let file = RecordFile {
        taskies: FORMAT,
        kind,
        updated_at,
        data: data.clone(),
    };
    serde_json::to_string(&file).unwrap_or_default()
}

/// Reads a record file found in the folder of `kind`, and checks the record with the domain's
/// rules, so a file another program wrote can never put a record on the device that the apps
/// would refuse to make.
pub fn decode(kind: Kind, text: &str) -> Result<Record, WebdavError> {
    if text.len() > MAX_SIZE {
        return Err(WebdavError::file(format!(
            "a record file is larger than {} KiB",
            MAX_SIZE / 1024
        )));
    }
    let file: RecordFile = serde_json::from_str(text)
        .map_err(|error| WebdavError::file(format!("not a Taskies record file ({error})")))?;
    if file.taskies != FORMAT {
        return Err(WebdavError::file(format!(
            "a record file of format {} (this app reads format {FORMAT})",
            file.taskies
        )));
    }
    if file.kind != kind {
        return Err(WebdavError::file(format!(
            "a {} record in the {} folder",
            file.kind.as_str(),
            kind.as_str()
        )));
    }
    if !(0..=MAX_TIME).contains(&file.updated_at) {
        return Err(WebdavError::file("a record file with a bad updatedAt time"));
    }
    let invalid = |reason: String| WebdavError::Record {
        kind: kind.as_str(),
        reason,
    };
    let id = file
        .data
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && !id.chars().any(char::is_control))
        .ok_or_else(|| invalid("id: must be a string without control characters".to_owned()))?
        .to_owned();
    kind.check(&file.data).map_err(invalid)?;
    Ok(Record {
        kind,
        id,
        data: file.data,
        updated_at: file.updated_at,
    })
}
