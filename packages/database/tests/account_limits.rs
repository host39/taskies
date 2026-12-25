use std::sync::Arc;

use serde_json::json;
use sqlx::PgPool;
use taskies_core::{Kind, PULL_BYTES, QUOTA_EXCEEDED, RecordRepository, SyncService, Write};
use taskies_database::SqlxRecordRepository;
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

async fn setup(pool: &PgPool) -> Result<Uuid> {
    sqlx::raw_sql("CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY)")
        .execute(pool)
        .await?;
    sqlx::migrate!("./migrations").run(pool).await?;
    let owner = Uuid::new_v4();
    sqlx::query("INSERT INTO auth.users VALUES ($1)")
        .bind(owner)
        .execute(pool)
        .await?;
    Ok(owner)
}

fn view(id: &str, name: &str) -> Write {
    Write {
        kind: Kind::Views,
        id: id.to_owned(),
        data: Some(json!({"id": id, "name": name})),
        updated_at: 1,
    }
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn quota_refuses_only_growth_and_rolls_back_the_whole_batch(pool: PgPool) -> Result<()> {
    let user = setup(&pool).await?;
    let records = SqlxRecordRepository::new(pool.clone());
    let original = view("one", "old");
    let mut tx = records.begin(user).await?;
    tx.write(std::slice::from_ref(&original)).await?;
    tx.commit().await?;

    let reduced = SqlxRecordRepository::with_record_quota(pool, 1);
    let mut tx = reduced.begin(user).await?;
    let error = tx
        .write(&[view("one", "new"), view("two", "next")])
        .await
        .unwrap_err();
    assert_eq!(error.code(), QUOTA_EXCEEDED);
    tx.commit().await?;
    let kept = records.find(user, Kind::Views, "one").await?.unwrap();
    assert_eq!(kept.data, original.data);
    assert!(records.find(user, Kind::Views, "two").await?.is_none());

    let mut tx = reduced.begin(user).await?;
    tx.write(&[Write {
        data: None,
        ..original
    }])
    .await?;
    tx.commit().await?;
    assert!(
        records
            .find(user, Kind::Views, "one")
            .await?
            .unwrap()
            .data
            .is_none()
    );
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn raw_pages_advance_at_the_byte_limit_without_losing_changes(pool: PgPool) -> Result<()> {
    let user = setup(&pool).await?;
    let records = Arc::new(SqlxRecordRepository::new(pool));
    let mut tx = records.begin(user).await?;
    let name = "a".repeat(PULL_BYTES / 8);
    let writes = (0..9)
        .map(|i| view(&i.to_string(), &name))
        .collect::<Vec<_>>();
    let seqs = tx.write(&writes).await?;
    tx.commit().await?;

    let sync = SyncService::new(records);
    let page = sync.exchange(user, 0, Vec::new(), false).await?;
    assert!(page.more);
    assert_eq!(page.cursor, seqs[6]);
    let bytes = page
        .pull
        .iter()
        .map(|row| row.data.as_ref().unwrap().get().len())
        .sum::<usize>();
    assert!(bytes <= PULL_BYTES);
    let rest = sync.sync(user, page.cursor, Vec::new()).await?;
    assert!(!rest.more);
    assert_eq!(rest.cursor, seqs[8]);
    assert_eq!(rest.pull[0].data, writes[7].data);
    assert_eq!(rest.pull[1].data, writes[8].data);
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires disposable PostgreSQL"]
async fn a_busy_account_has_a_bounded_wait_and_another_can_work(pool: PgPool) -> Result<()> {
    let user = setup(&pool).await?;
    let records = SqlxRecordRepository::new(pool);
    let held = records.begin(user).await?;
    let other = Uuid::new_v4();
    let wait = records.begin_shared(user);
    let (result, independent) = tokio::join!(wait, records.begin(other));
    independent?.commit().await?;
    let Err(error) = result else {
        panic!("writer should be busy")
    };
    assert_eq!(error.code(), "ACCOUNT_BUSY");
    held.commit().await?;
    records.begin(user).await?.commit().await?;
    Ok(())
}
