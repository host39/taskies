use taskies_core::BoxError;

use crate::config::{connect_options, pool_options};
use crate::operations::start;
use crate::{DbConfig, Env};

pub async fn execute() -> Result<(), BoxError> {
    let env = Env::load();
    start(&env)?;
    let config = DbConfig::parse(&env)?;
    let pool = pool_options(&config)
        .max_connections(1)
        .connect_with(connect_options(&config))
        .await?;
    let mut transaction = pool.begin().await?;
    let ended = rsauth::end_restored_access(&mut transaction).await?;
    transaction.commit().await?;
    pool.close().await;
    tracing::info!(
        sessions = ended.sessions,
        access_tokens = ended.access_tokens,
        account_links = ended.account_links,
        unfinished = ended.unfinished,
        "database.restore.access.ended"
    );
    Ok(())
}
