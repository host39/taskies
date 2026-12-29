//! Group key changes on the connection used by sharing storage.

use async_trait::async_trait;
use sqlx::PgConnection;
use taskies_core::DomainResult;

/// Runs before the membership transaction takes any Taskies locks.
#[async_trait]
pub trait GroupStep: Send {
    async fn run(self: Box<Self>, connection: &mut PgConnection) -> DomainResult<()>;
}
