//! Only the two ownership keys from RSAuth are needed by repository integration tests.

use sqlx::PgPool;
use uuid::Uuid;

pub(crate) async fn accounts<const N: usize>(pool: &PgPool) -> [Uuid; N] {
    sqlx::raw_sql(
        "CREATE SCHEMA auth;
         CREATE TABLE auth.users (id uuid PRIMARY KEY);
         CREATE TABLE auth.vaults (
             user_id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE
         )",
    )
    .execute(pool)
    .await
    .expect("auth ownership keys");
    sqlx::migrate!("./migrations")
        .run(pool)
        .await
        .expect("migrated");
    let users = std::array::from_fn(|_| Uuid::new_v4());
    sqlx::query(
        "WITH registered AS (INSERT INTO auth.users SELECT * FROM UNNEST($1::uuid[]) RETURNING id)
         INSERT INTO auth.vaults SELECT id FROM registered",
    )
    .bind(users.as_slice())
    .execute(pool)
    .await
    .expect("accounts with vaults");
    users
}
