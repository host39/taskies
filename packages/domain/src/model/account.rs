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
}

/// A sync backend the user connected on this device. Accounts never leave the device: they
/// are not synced and backups leave them out. Credentials live apart, in the secret store.
///
/// Room for later: a Taskies account may get an `encrypted` flag (end-to-end encryption of
/// the records the API stores). It is mutually exclusive with CalDAV, whose other clients
/// could not decrypt the data, so it will only exist on `AccountKind::Taskies`, and moving a
/// project between an encrypted account and a CalDAV account stays possible both ways.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub kind: AccountKind,
    /// What the sidebar shows, for example "Work Nextcloud".
    pub name: String,
    /// Server base URL (Taskies) or the CalDAV principal or home set URL.
    pub url: String,
    /// CalDAV user name; empty for Taskies.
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
