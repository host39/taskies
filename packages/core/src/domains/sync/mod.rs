//! Sync: the records the Taskies API stores for each user and the push and pull rules of
//! `docs/sync.md`.

pub mod entities;
pub mod repositories;
pub mod services;

pub use crate::domains::sync::entities::{
    Change, Kind, MAX_DATA, MAX_ID, MAX_PUSH, PULL_LIMIT, Record, Verdict, Write, encrypted, judge,
    key_id, keyring_enabled,
};
pub use crate::domains::sync::repositories::{RecordRepository, RecordTransaction, Status, Vaults};
pub use crate::domains::sync::services::{
    Accepted, ENCRYPTION_OFF, ENCRYPTION_ON, KEYRING, KEYRING_KEPT, KEYRING_MOVED, OTHER_KEY,
    OTHER_KEYRING, Reason, Rejected, SyncService, Synced,
};
