//! Attachment file routes of the Taskies API (`docs/sync.md`, "Attachments"). The metadata
//! syncs as `attachments` records; these routes move only the bytes.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// The header a client may send with an upload: the SHA-256 of the body in hexadecimal. The
/// server checks the body against it as well as against the attachment record.
pub const CHECKSUM_HEADER: &str = "X-Content-SHA256";

/// `PUT /api/v1/attachments/{id}` answer, inside `{ data }`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct UploadedAttachment {
    pub id: String,
    /// Bytes stored.
    #[cfg_attr(test, ts(type = "number"))]
    pub size: u64,
    /// SHA-256 of the stored bytes, lowercase hexadecimal.
    pub sha256: String,
}
