use std::time::Duration;

use crate::config::{connect_options, pool_options};
use crate::types::{DbConfig, DbPool};

/// Readiness checks give up after this long so a down database cannot stall the probe.
const PING_TIMEOUT: Duration = Duration::from_secs(3);
const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(5);

/// Connections open on first use, including the server's startup schema check.
pub fn create_pool(config: &DbConfig) -> DbPool {
    pool_options(config)
        .acquire_timeout(config.connection_timeout.min(ACQUIRE_TIMEOUT))
        .connect_lazy_with(connect_options(config).options([("statement_timeout", "20s")]))
}

/// `true` when the database answers `SELECT 1` in time.
pub async fn ping(pool: &DbPool) -> bool {
    let query = sqlx::query("SELECT 1").execute(pool);
    matches!(tokio::time::timeout(PING_TIMEOUT, query).await, Ok(Ok(_)))
}

pub async fn storage_installation(pool: &DbPool) -> Result<uuid::Uuid, sqlx::Error> {
    sqlx::query_scalar("SELECT id FROM storage_installation WHERE singleton")
        .fetch_one(pool)
        .await
}
