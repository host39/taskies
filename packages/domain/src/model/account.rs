use serde::{Deserialize, Serialize};

use crate::model::Timestamp;

/// The kind of sync backend an account connects to (`docs/sync.md`, "Accounts").
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum AccountKind {
    /// The Taskies API.
    Taskies,
    /// A CalDAV server (Nextcloud, Radicale, Fastmail, ...).
    Caldav,
    /// A folder on a WebDAV server (Nextcloud Files, ownCloud, Apache, rclone, ...), one JSON
    /// file per record.
    Webdav,
    /// An EteSync (Etebase) server: task lists end-to-end encrypted by the protocol itself.
    Etesync,
}

/// A sync backend the user connected on this device. Accounts never leave the device: they
/// are not synced and backups leave them out. Credentials live apart, in the secret store.
///
/// End-to-end encryption (`docs/e2ee.md`) lives in a Taskies account's `state` (its key vault's
/// key id and epoch), with the cached key in the secret store. It is mutually exclusive with CalDAV, whose other
/// clients could not decrypt the data, and with WebDAV, which stores records as plain JSON.
/// EteSync encrypts on its own (`docs/sync.md`, "EteSync") and works beside it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub kind: AccountKind,
    /// What the sidebar shows, for example "Work Nextcloud".
    pub name: String,
    /// Server base URL (Taskies, EteSync), the CalDAV principal or home set URL, or the WebDAV
    /// folder.
    pub url: String,
    /// CalDAV, WebDAV or EteSync user name; empty for Taskies.
    #[serde(default)]
    pub username: String,
    /// Sync state the adapter owns (cursor, ETags, last error, last sync time).
    #[cfg_attr(feature = "ts", ts(type = "unknown"))]
    #[serde(default)]
    pub state: serde_json::Value,
    /// Position in the sidebar, ascending.
    #[serde(default)]
    pub order: f64,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub created_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: Timestamp,
}
