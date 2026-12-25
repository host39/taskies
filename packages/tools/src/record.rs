//! The records the tools read and the writes they hand back.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One record of the user, as the caller holds it: the synced kind (`tasks`, `timeEntries`),
/// the id, and the JSON document; a deleted record has no data.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Record {
    pub kind: String,
    pub id: String,
    pub data: Option<Value>,
    /// Trusted sync metadata: this project is owned by someone else.
    #[serde(default)]
    pub joined: bool,
}

/// A write a tool asks the caller to store: the new document, or `None` to delete the record.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Put {
    pub kind: String,
    pub id: String,
    pub data: Option<Value>,
    pub updated_at: i64,
}
