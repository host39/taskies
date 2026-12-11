//! The Taskies backup format (`docs/backup.md`).
//!
//! A backup is a ZIP archive with `manifest.json`, a readable `data.json`, and attachment
//! files, optionally encrypted as a whole with a password (age). This crate writes and reads
//! that format and plans imports; it takes and returns bytes and does no IO, so the web app
//! (through WebAssembly), the desktop and mobile apps, and the server share it.

mod archive;
pub mod crypto;
pub mod data;
pub mod error;
pub mod export;
pub mod import;
pub mod json;
pub mod manifest;
mod repair;
pub mod report;

pub use crate::crypto::{WORK_FACTOR, is_encrypted, recipient, seal, unseal};
pub use crate::data::{Change, Counts, Data, Record, Rows, ViewSetting};
pub use crate::error::BackupError;
pub use crate::export::{ExportOptions, export, file_name, select};
pub use crate::import::{Backup, ImportOptions, open, plan};
pub use crate::json::FORMAT_VERSION;
pub use crate::manifest::{Attachment, AttachmentEntry, FileEntry, Manifest, is_safe_id};
pub use crate::report::{Mode, Plan, Report, Tally};

#[cfg(test)]
mod tests;
