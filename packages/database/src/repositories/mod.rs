//! `sqlx` implementations of the repository traits (ports) defined in `taskies-core`.
//!
//! One module per aggregate, re-exported here. Map driver errors with
//! `DomainError::internal("database.<area>.<operation>.failed", error)`.

pub mod backups;
pub mod groups;
pub mod records;
pub mod shares;

#[cfg(test)]
#[path = "../../tests/support/registered.rs"]
mod registered;

pub use crate::repositories::backups::SqlxBackupRepository;
pub use crate::repositories::records::SqlxRecordRepository;
pub use crate::repositories::shares::SqlxShareRepository;
