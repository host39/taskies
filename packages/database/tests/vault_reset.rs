//! A vault reset removes its data without deleting the user's login.
mod support;

use sqlx::PgPool;

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn starting_over_removes_only_the_reset_vaults_data(pool: PgPool) -> Result<(), sqlx::Error> {
    support::accounts::<2>(&pool).await;
    sqlx::raw_sql(include_str!("support/vault_reset.sql"))
        .execute(&pool)
        .await?;
    Ok(())
}
