//! Sync routes of the Taskies API (`docs/sync.md`, "Taskies API"). Records travel as the JSON the
//! device store holds; `seq` values and client times are plain numbers (well below 2^53).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use crate::sharing::SharedList;

/// `POST /api/v1/sync/retire` request: atomically remove a verified source project.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RetireProjectRequest {
    /// As in `POST /api/v1/sync`.
    #[serde(default)]
    #[cfg_attr(test, ts(optional, as = "Option<f64>"))]
    pub cursor: Option<i64>,
    /// At most 500 deletions, each with its exact base revision.
    #[serde(default)]
    #[cfg_attr(test, ts(optional, as = "Option<Vec<PushChange>>"))]
    pub push: Vec<PushChange>,
}

/// `POST /api/v1/sync` request.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SyncRequest {
    /// The highest `seq` this device has seen; `0` or absent on the first sync.
    #[serde(default)]
    #[cfg_attr(test, ts(optional, as = "Option<f64>"))]
    pub cursor: Option<i64>,
    /// At most 500 changes.
    #[serde(default)]
    #[cfg_attr(test, ts(optional, as = "Option<Vec<PushChange>>"))]
    pub push: Vec<PushChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paired_title: Option<PairedTaskTitle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paired_notes: Option<PairedTaskNotes>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paired_completion: Option<PairedTaskCompletion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paired_create: Option<PairedTaskCreate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paired_link: Option<PairedTaskLink>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paired_planning: Option<PairedTaskPlanning>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paired_deletion_state: Option<PairedDeletionTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub paired_delete: Option<PairedTaskDelete>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTaskTitle {
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub base: i64,
    pub title: String,
    pub server: String,
    pub remote_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTaskNotes {
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub base: i64,
    pub notes: String,
    pub server: String,
    pub remote_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTaskCompletion {
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    pub done: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTaskCreate {
    pub project_id: String,
    pub title: String,
    pub server: String,
    pub peer_user_id: String,
    pub remote_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTaskLink {
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTaskPlanning {
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    pub planning: PairedPlanningFields,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(tag = "field", rename_all = "lowercase", deny_unknown_fields)]
pub enum PairedPlanningFields {
    Schedule {
        #[serde(deserialize_with = "present_date")]
        start: Option<String>,
        #[serde(deserialize_with = "present_date")]
        due: Option<String>,
    },
    Priority {
        priority: u8,
    },
}

fn present_date<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    Option::deserialize(input)
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedDeletionTarget {
    pub id: String,
    pub server: String,
    pub remote_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTaskDelete {
    pub target: PairedDeletionTarget,
    #[cfg_attr(test, ts(type = "number"))]
    pub base: i64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTimeRequest {
    pub id: String,
    pub server: String,
    pub remote_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTimeEntry {
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub started_at: i64,
    #[schema(required)]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub ended_at: Option<i64>,
    #[schema(required)]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub paused_at: Option<i64>,
    #[cfg_attr(test, ts(type = "number"))]
    pub paused_ms: i64,
    pub note: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedTimeSnapshot {
    pub source_owner: String,
    pub task_id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub task_created_at: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub generation: i64,
    pub entries: Vec<PairedTimeEntry>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PairedLabelRequest {
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub base: i64,
    pub task_id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub task_base: i64,
    pub server: String,
    pub remote_task: String,
    pub remote_label: String,
    pub linked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub verify_assignment: Option<bool>,
}

/// One pushed change. `data: null` deletes the record.
/// `sourceList` identifies the joined list the device read from before any move or deletion.
/// With `createIfMissing: true`, an existing live row or tombstone wins.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PushChange {
    /// `projects`, `sections`, `labels`, `tasks`, `filters`, `views`, `settings`,
    /// `timeEntries`, or `attachments`.
    pub kind: String,
    pub id: String,
    #[schema(value_type = Option<Object>)]
    pub data: Option<Value>,
    /// Client time of the change, in milliseconds.
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: i64,
    /// The `seq` of the record when the device last saw it; `null` for a record it never got
    /// from the server.
    #[serde(default)]
    #[cfg_attr(test, ts(type = "number | null"))]
    pub base: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub source_list: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub create_if_missing: Option<bool>,
}

/// `POST /api/v1/sync` response. Not wrapped in `{ data }`: `docs/sync.md` defines this shape.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SyncResponse {
    /// The cursor for the next sync. While `more` is `true` it stops at the last pulled record,
    /// and the changes accepted in this request come back in a later pull.
    #[cfg_attr(test, ts(type = "number"))]
    pub cursor: i64,
    pub accepted: Vec<AcceptedChange>,
    pub rejected: Vec<RejectedChange>,
    /// Records with `seq > cursor`, oldest first, at most 1,000, without the ones just accepted.
    pub pull: Vec<SyncRecord>,
    /// `true`: call again with the returned `cursor` (and no push) for the rest.
    pub more: bool,
    /// Every shared list the account can reach now. Only answers to paired edits leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub shares: Option<Vec<SharedList>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AcceptedChange {
    pub kind: String,
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub seq: i64,
    /// The change won over a deletion this device had not seen.
    pub revived: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
#[serde(rename_all = "camelCase")]
pub struct RejectedChange {
    pub kind: String,
    pub id: String,
    /// `conflict` (the server's copy wins: store `current`) or `invalid` (see `message`).
    pub reason: String,
    /// What was wrong with an invalid change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Set when the change does not match the account's encryption: `ENCRYPTION_REQUIRED`,
    /// `ENCRYPTION_KEY_REPLACED` or `ENCRYPTION_OFF`. Read the key vault again, then send the
    /// change as it requires.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// The server's copy of a conflicting record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<RecordVersion>,
}

/// The server's copy of a record (`data: null` for a deletion).
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RecordVersion {
    #[schema(value_type = Option<Object>)]
    pub data: Option<Value>,
    #[cfg_attr(test, ts(type = "number"))]
    pub seq: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: i64,
}

/// JSON forwarded from storage without allocating each nested value.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(transparent)]
pub struct StoredJson(pub Box<serde_json::value::RawValue>);

impl PartialEq for StoredJson {
    fn eq(&self, other: &Self) -> bool {
        self.0.get() == other.0.get()
    }
}

impl Eq for StoredJson {}

/// A pulled record (`data: null` for a deletion).
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SyncRecord {
    pub kind: String,
    pub id: String,
    #[schema(value_type = Option<Object>)]
    #[cfg_attr(test, ts(as = "Option<Value>"))]
    pub data: Option<StoredJson>,
    #[cfg_attr(test, ts(type = "number"))]
    pub seq: i64,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: i64,
}

/// `GET /api/v1/sync/status`, inside `{ data }`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    /// The highest `seq` of the caller's records; `0` without any.
    #[cfg_attr(test, ts(type = "number"))]
    pub seq: i64,
    /// Live records (not deletions) per kind; kinds without any are left out.
    #[cfg_attr(test, ts(type = "Record<string, number>"))]
    pub counts: BTreeMap<String, i64>,
}

/// `DELETE /api/v1/records` request.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ClearRecordsRequest {
    /// Must be `true`.
    pub confirm: bool,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn reads_a_request_without_cursor_or_push() {
        let request: SyncRequest = serde_json::from_value(json!({})).expect("parses");
        assert_eq!(request, SyncRequest::default());
    }

    #[test]
    fn reads_null_data_as_a_deletion() {
        let change: PushChange = serde_json::from_value(json!({
            "kind": "labels", "id": "l9", "data": null, "updatedAt": 1, "base": 40
        }))
        .expect("parses");
        assert_eq!(change.data, None);
        assert_eq!(change.base, Some(40));
    }

    #[test]
    fn omits_empty_rejection_fields() {
        let rejected = RejectedChange {
            kind: "labels".to_owned(),
            id: "l9".to_owned(),
            reason: "invalid".to_owned(),
            message: Some("Unknown".to_owned()),
            code: None,
            current: None,
        };
        assert_eq!(
            serde_json::to_value(rejected).expect("serializes"),
            json!({ "kind": "labels", "id": "l9", "reason": "invalid", "message": "Unknown" })
        );
    }
}
