use serde::{Deserialize, Serialize};

use crate::model::Timestamp;

/// A file attached to a task (issue #5): its metadata. The bytes live apart from the record, in
/// the device's blob store and, for Taskies accounts, the server's file storage, addressed by
/// the attachment's id. The record syncs like any other; the rules are in `crate::attachment`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub task_id: String,
    /// The file name, without any folder.
    pub name: String,
    /// A plain `type/subtype` in lowercase, without parameters.
    pub mime_type: String,
    /// Bytes.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub size: u64,
    /// SHA-256 of the bytes, lowercase hexadecimal.
    pub sha256: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub created_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: Timestamp,
}
