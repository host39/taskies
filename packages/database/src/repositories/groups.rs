//! Group key changes on the connection used by sharing storage.

use std::collections::HashMap;

use async_trait::async_trait;
use sqlx::PgConnection;
use taskies_core::DomainResult;
use taskies_core::domains::sync::repositories::VaultStatus;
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
}
