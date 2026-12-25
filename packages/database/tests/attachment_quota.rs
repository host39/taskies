use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use sqlx::PgPool;
use taskies_core::testing::MemoryBlobs;
use taskies_core::{AttachmentService, BlobStore, Kind, QUOTA_EXCEEDED, RecordRepository, Write};
use taskies_database::SqlxRecordRepository;
use uuid::Uuid;

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn uploads_share_the_account_reservation_across_api_instances(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    sqlx::raw_sql("CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY)")
        .execute(&pool)
        .await?;
    sqlx::migrate!("./migrations").run(&pool).await?;
    let owner = Uuid::new_v4();
    sqlx::query("INSERT INTO auth.users VALUES ($1)")
        .bind(owner)
        .execute(&pool)
        .await?;
    let records = SqlxRecordRepository::new(pool.clone());
    let row = |id: &str| Write {
        kind: Kind::Attachments,
        id: id.to_owned(),
        data: Some(json!({
            "id": id, "taskId": "t1", "name": "report.txt", "mimeType": "text/plain",
            "size": 5, "sha256":"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
            "createdAt": 1, "updatedAt": 1
        })),
        updated_at: 1,
    };
    let mut tx = records.begin(owner).await?;
    tx.write(&[row("a"), row("b")]).await?;
    tx.commit().await?;

    let blobs = Arc::new(MemoryBlobs::default());
    let service = || {
        AttachmentService::new(
            Arc::new(SqlxRecordRepository::new(pool.clone())),
            blobs.clone(),
            5,
        )
    };
    let (first, second) = (service(), service());
    let held = records.begin(owner).await?;
    let bytes = || b"hello".as_slice().into();
    let mut a = Box::pin(first.upload(owner, "a", bytes(), None));
    let mut b = Box::pin(second.upload(owner, "b", bytes(), None));
    // Both requests wait behind the same account writer, including on another pool connection.
    assert!(
        tokio::time::timeout(Duration::from_millis(100), async {
            tokio::select! { _ = &mut a => (), _ = &mut b => () }
        })
        .await
        .is_err()
    );
    assert!(blobs.list(owner).await?.is_empty());
    held.commit().await?;
    let (a, b) = tokio::join!(a, b);
    let (accepted, refused, error) = match (a, b) {
        (Ok(_), Err(error)) => ("a", "b", error),
        (Err(error), Ok(_)) => ("b", "a", error),
        other => panic!("expected exactly one upload to fit: {other:?}"),
    };
    assert_eq!(error.code(), QUOTA_EXCEEDED);
    assert_eq!(error.context()["used"], 5);
    assert_eq!(blobs.list(owner).await?.len(), 1);
    first.delete(owner, accepted).await?;
    second.upload(owner, refused, bytes(), None).await?;
    assert_eq!(blobs.list(owner).await?[0].size, 5);
    Ok(())
}
