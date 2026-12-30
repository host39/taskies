//! Group key changes on the connection used by sharing storage.

use std::collections::HashMap;

use async_trait::async_trait;
use rsauth::JobVault;
use sqlx::{PgConnection, Postgres, Transaction};
use taskies_core::domains::sync::repositories::{CheckedVault, VaultStatus};
use taskies_core::{DomainError, DomainResult};
use uuid::Uuid;

use crate::repositories::query_error;

pub async fn reserve_list_groups(
    connection: &mut PgConnection,
    owner: Uuid,
    reserved: &[(Uuid, String)],
) -> DomainResult<()> {
    if reserved.is_empty() {
        return Ok(());
    }
    let (groups, lists): (Vec<_>, Vec<_>) = reserved.iter().cloned().unzip();
    sqlx::query(
        "INSERT INTO list_groups (group_id, owner_id, list_id)
         SELECT group_id, $1, list_id FROM UNNEST($2::uuid[], $3::text[]) AS pairs(group_id, list_id)",
    )
    .bind(owner)
    .bind(groups)
    .bind(lists)
    .execute(connection)
    .await
    .map_err(|error| {
        if error
            .as_database_error()
            .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
        {
            DomainError::business_rule("The list key already exists.", "SHARING_CONFLICT")
        } else {
            query_error("database.sharing.groups.reserve.failed")(error)
        }
    })?;
    Ok(())
}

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
