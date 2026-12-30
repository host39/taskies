//! Group key changes on the connection used by sharing storage.

use std::collections::HashMap;

use async_trait::async_trait;
use rsauth::JobVault;
use sqlx::{PgConnection, Postgres, Transaction};
use taskies_core::domains::sync::repositories::{CheckedVault, VaultStatus};
use taskies_core::{DomainError, DomainResult};
use uuid::Uuid;

/// Runs before the membership transaction takes any Taskies locks.
#[async_trait]
pub trait GroupStep: Send {
    async fn run(self: Box<Self>, connection: &mut PgConnection) -> DomainResult<()>;
}

/// Reads current group keys and holds them until the caller's transaction ends.
#[async_trait]
pub trait GroupKeys: Send + Sync {
    async fn hold(
        &self,
        connection: &mut PgConnection,
        user: Uuid,
        groups: &[String],
    ) -> DomainResult<HashMap<String, VaultStatus>>;

    async fn check_job(
        &self,
        _transaction: &mut Transaction<'_, Postgres>,
        _job: &JobVault,
    ) -> DomainResult<Option<CheckedVault>> {
        Err(DomainError::internal(
            "database.vault.job.unavailable",
            "No RSAuth job checker is configured",
        ))
    }
}
