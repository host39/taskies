//! `sqlx` implementations of the repository traits (ports) defined in `taskies-core`.
//!
//! One module per aggregate, re-exported here.

use taskies_core::DomainError;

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

fn query_error(key: &'static str) -> impl Fn(sqlx::Error) -> DomainError + Copy {
    move |error| {
        if matches!(error, sqlx::Error::PoolTimedOut)
            || error
                .as_database_error()
                .and_then(sqlx::error::DatabaseError::code)
                .as_deref()
                == Some("57014")
        {
            return DomainError::business_rule(
                "The database is busy. Try again shortly.",
                "DATABASE_BUSY",
            );
        }
        DomainError::internal(key, error)
    }
}
