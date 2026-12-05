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

/// True when the records hold a keyring with end-to-end encryption on (`docs/e2ee.md`): the
/// other records are then ciphertext to anyone without the key.
pub fn encrypted(records: &[Record]) -> bool {
    records.iter().any(|record| {
        record.kind == "keyring"
            && record
                .data
                .as_ref()
                .and_then(|data| data.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
    })
}
