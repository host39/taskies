//! Database operations for API startup and the one-shot migration and seed commands.

pub mod describe;
pub mod migrate;
pub mod readonly;
pub mod restore;
pub mod unlock;

use taskies_core::{BoxError, Environment, LogLevel};
use taskies_logger::LoggerOptions;

use crate::env::{Env, EnvParser};

/// Parses `ENVIRONMENT` and `LOG_LEVEL` and installs the logger for a one-shot binary. Also
/// installs rustls's aws-lc-rs provider (hybrid post-quantum key exchange first) as the process
/// default, so a TLS client built without an explicit provider neither panics on the two linked
/// providers (rsauth's ring and aws-lc-rs) nor falls back to classical key exchange.
pub fn start(env: &Env) -> Result<Environment, BoxError> {
    // Fails only when a provider is already installed.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let mut parser = EnvParser::new(env);
    let environment = parser.parse::<Environment>("ENVIRONMENT");
    let level = parser.parse_or("LOG_LEVEL", LogLevel::Info);
    parser.finish("database.env.invalid")?;
    taskies_logger::init(LoggerOptions { environment, level })?;
    Ok(environment)
}
