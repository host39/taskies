//! Operator recovery for a locked RSAuth account, without an application session.

use taskies_core::BoxError;

use crate::config::{connect_options, pool_options};
use crate::operations::start;
use crate::{DbConfig, Env};

/// Clears a password lockout using the stable RSAuth operator function (ADR-025).
pub async fn execute(username: &str) -> Result<(), BoxError> {
    let username = username.trim();
    if username.is_empty() {
        return Err("supply the username of the account to unlock".into());
    }
    let env = Env::load();
    start(&env)?;
    let config = DbConfig::parse(&env)?;
    let pool = pool_options(&config)
        .max_connections(1)
        .connect_with(connect_options(&config))
        .await?;
    let result = sqlx::query_scalar::<_, bool>(
        "SELECT auth.unlock_account(id) FROM auth.users WHERE lower(username) = lower($1)",
    )
    .bind(username)
    .fetch_optional(&pool)
    .await;
    pool.close().await;
    if result? != Some(true) {
        return Err("no account with that username was found".into());
    }
    tracing::info!("database.account.unlocked");
    Ok(())
}
