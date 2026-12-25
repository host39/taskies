//! Server backups (`docs/backup.md`, "Server Backups"): scheduled and manual snapshots of an
//! account's records and attachment files, written in the backup format of `taskies-backup`,
//! encrypted to the operator's key, kept with a retention count, and restored in one
//! transaction.

mod entities;
mod jobs;
mod repository;
mod service;
#[cfg(test)]
mod tests;

pub use crate::domains::backups::entities::{
    Limits, Overview, Preview, Restored, Schedule, Settings, Snapshot, State, Trigger,
};
pub use crate::domains::backups::jobs::RATE_LIMITED;
pub use crate::domains::backups::repository::BackupRepository;
pub use crate::domains::backups::service::{BACKUPS_OFF, BackupService, Ports};
