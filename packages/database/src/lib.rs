//! Persistence: Postgres client, environment parsing, migrations, seed, and the `sqlx`
//! implementations of the repository traits defined in `taskies-core`.
//!
//! Startup and manual commands share the embedded migrations. Seed data stays separate.

#[cfg(test)]
extern crate self as taskies_database;

pub mod client;
pub mod config;
pub mod env;
pub mod operations;
pub mod repositories;
pub mod types;

pub use crate::client::{create_pool, ping, storage_installation};
pub use crate::env::{Env, EnvError, EnvParser};
pub use crate::repositories::{SqlxBackupRepository, SqlxRecordRepository, SqlxShareRepository};
pub use crate::types::{DbConfig, DbPool, DbSsl, ReadonlyConfig};
