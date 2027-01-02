use std::time::{Duration, Instant};

use sqlx::PgPool;
use taskies_core::{BoxError, RecordRepository};
use taskies_database::{DbConfig, Env, SqlxRecordRepository, create_pool};
use uuid::Uuid;

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn runtime_connections_enforce_deadlines_and_recover(
    disposable: PgPool,
) -> Result<(), BoxError> {
    let mut config = DbConfig::parse(&Env::load())?;
    config.database = disposable
        .connect_options()
        .get_database()
        .expect("disposable database")
        .to_owned();
    config.pool_max = 1;
    let pool = create_pool(&config);
    assert_eq!(pool.options().get_acquire_timeout(), Duration::from_secs(5));

    let mut held = pool.acquire().await?;
    let timeout: String = sqlx::query_scalar("SHOW statement_timeout")
        .fetch_one(&mut *held)
        .await?;
    assert_eq!(timeout, "20s");

    let records = SqlxRecordRepository::new(pool.clone());
    let started = Instant::now();
    let error = records
        .snapshot(Uuid::nil(), 0)
        .await
        .expect_err("pool stays full");
    assert_eq!(error.code(), "DATABASE_BUSY");
    assert!(started.elapsed() < Duration::from_secs(8));
    drop(held);

    let recovered: i32 = sqlx::query_scalar("SELECT 1").fetch_one(&pool).await?;
    assert_eq!(recovered, 1);
    pool.close().await;
    Ok(())
}
