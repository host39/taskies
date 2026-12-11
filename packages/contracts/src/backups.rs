//! Server backup routes of the Taskies API (`docs/backup.md`, "Server Backups"). Times are Unix
//! milliseconds.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// A user's backup settings: `PUT /api/v1/backups/settings` body, and part of the overview.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct BackupSettings {
    /// `off`, `daily`, or `weekly`.
    pub schedule: String,
    /// Time of day of a scheduled backup, in minutes after midnight in `zone` (0 to 1439).
    pub minute: u16,
    /// Day of a weekly backup: 0 is Monday, 6 is Sunday.
    pub weekday: u8,
    /// IANA time zone name (`Europe/Berlin`).
    pub zone: String,
    /// How many backups to keep, 1 to `maxKeep`.
    pub keep: u16,
}

/// One stored backup.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub id: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: i64,
    /// Bytes of the stored, encrypted file.
    #[cfg_attr(test, ts(type = "number"))]
    pub size: u64,
    /// Live records per kind when it was taken (`tasks`, `projects`, `attachments`, ...).
    #[cfg_attr(test, ts(type = "Record<string, number>"))]
    pub counts: BTreeMap<String, u64>,
    /// `manual`, `scheduled`, or `restore` (taken right before a restore, to undo it).
    pub trigger: String,
    /// True when the account had end-to-end encryption on: the server cannot read it.
    pub encrypted: bool,
}

/// `GET /api/v1/backups` answer, inside `{ data }`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct BackupOverview {
    /// False when the server has no backup key: server backups are off.
    pub enabled: bool,
    pub settings: BackupSettings,
    /// The next scheduled backup.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub next_at: Option<i64>,
    /// When the last backup failed, cleared by the next success.
    #[cfg_attr(test, ts(type = "number | null"))]
    pub failed_at: Option<i64>,
    pub error: Option<String>,
    /// The most backups the server keeps per account.
    pub max_keep: u16,
    /// Newest first.
    pub backups: Vec<BackupInfo>,
}

/// `GET /api/v1/backups/{id}/preview` answer, inside `{ data }`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct BackupPreview {
    pub backup: BackupInfo,
    /// Live records per kind now, to compare with the backup's counts.
    #[cfg_attr(test, ts(type = "Record<string, number>"))]
    pub current: BTreeMap<String, u64>,
    /// True when the backup was taken with another end-to-end encryption key than the account
    /// has now (the passphrase or key changed since).
    pub key_changed: bool,
}

/// `POST /api/v1/backups/{id}/restore` body.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RestoreRequest {
    /// Must be `true`: the account's data is replaced.
    pub confirm: bool,
}

/// `POST /api/v1/backups/{id}/restore` answer, inside `{ data }`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    /// The backup of the state before the restore: restoring it undoes the restore.
    pub undo: BackupInfo,
    /// Records written (changed or added).
    #[cfg_attr(test, ts(type = "number"))]
    pub written: u64,
    /// Records deleted.
    #[cfg_attr(test, ts(type = "number"))]
    pub deleted: u64,
}
