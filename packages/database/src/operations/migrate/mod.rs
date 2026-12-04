//! Schema migrations: rsauth's `auth` schema first (the application's tables reference
//! `auth.users`), then the application's own, embedded at compile time from
//! `packages/database/migrations/`.
//!
//! Files are append-only once committed: `sqlx` stores a checksum per applied migration and
//! refuses to run when a committed file changes. See `docs/adr/002-database-migrations-and-seed.md`.

pub mod seed;

use sqlx::migrate::Migrator;
use taskies_core::BoxError;

use crate::types::DbPool;

pub static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

/// Applies pending `auth` migrations, then the application's, and returns how many application
/// migrations the binary embeds in total. Safe on every start: rsauth serializes concurrent runs
/// with an advisory lock and skips applied migrations, and so does sqlx.
pub async fn run(pool: &DbPool) -> Result<usize, BoxError> {
    rsauth::migrate(pool).await?;
    MIGRATOR.run(pool).await?;
    Ok(MIGRATOR.iter().count())
}
