mod support;

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::json;
use sqlx::PgPool;
use taskies_core::testing::MemoryBlobs;
use taskies_core::testing::e2ee::{envelope, file};
use taskies_core::{
    AttachmentService, BlobKey, BlobStore, Kind, QUOTA_EXCEEDED, RecordRepository, Write,
};
use taskies_database::SqlxRecordRepository;

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn uploads_share_the_account_reservation_across_api_instances(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let [owner] = support::accounts(&pool).await;
    let records = SqlxRecordRepository::new(pool.clone());
    let row = |id: &str| Write {
        kind: Kind::Attachments,
        id: id.to_owned(),
        data: Some(envelope("attachments", id, &json!({"id": id}))),
        updated_at: 1,
    };
    let mut tx = records.begin(owner).await?;
    tx.write(&[row("a"), row("b")]).await?;
    tx.commit().await?;

    let blobs = Arc::new(MemoryBlobs::default());
    let quota = u64::try_from(file("a", b"hello").len())?;
    let service = || {
        AttachmentService::new(
            Arc::new(SqlxRecordRepository::new(pool.clone())),
            blobs.clone(),
            quota,
        )
    };
    let (first, second) = (service(), service());
    let held = records.begin(owner).await?;
    let bytes = |id| file(id, b"hello").into();
    let mut a = Box::pin(first.upload(owner, "a", bytes("a"), None));
    let mut b = Box::pin(second.upload(owner, "b", bytes("b"), None));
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
    assert_eq!(error.context()["used"], quota);
    assert_eq!(blobs.list(owner).await?.len(), 1);
    first.delete(owner, accepted).await?;
    second.upload(owner, refused, bytes(refused), None).await?;
    assert_eq!(blobs.list(owner).await?[0].size, quota);
    Ok(())
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn old_attachment_survives_a_recent_server_side_deletion(
    pool: PgPool,
) -> Result<(), Box<dyn std::error::Error>> {
    let [owner] = support::accounts(&pool).await;
    let records = Arc::new(SqlxRecordRepository::new(pool));
    let blobs = Arc::new(MemoryBlobs::default());
    let service = AttachmentService::new(records.clone(), blobs.clone(), 32_000);
    let id = "undo-file";
    let key = BlobKey::new(owner, id);
    let orphan = BlobKey::new(owner, "no-record");
    let write = |data| Write {
        kind: Kind::Attachments,
        id: id.into(),
        data,
        updated_at: 1,
    };
    let mut tx = records.begin(owner).await?;
    tx.write(&[write(Some(envelope("attachments", id, &json!({"id": id}))))])
        .await?;
    tx.commit().await?;
    blobs.put(&key, file(id, b"undo").into()).await?;
    blobs
        .put(&orphan, file("no-record", b"orphan").into())
        .await?;
    let mut tx = records.begin(owner).await?;
    tx.write(&[write(None)]).await?;
    tx.commit().await?;

    let now = i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())?;
    let grace = 24 * 60 * 60 * 1_000;
    assert_eq!(service.clean(now, grace).await?, 1);
    assert!(blobs.get(&key).await?.is_some());
    assert!(blobs.get(&orphan).await?.is_none());

    let mut tx = records.begin(owner).await?;
    tx.write(&[write(Some(envelope("attachments", id, &json!({"id": id}))))])
        .await?;
    tx.commit().await?;
    assert_eq!(
        service.download(owner, id).await?.1.size,
        file(id, b"undo").len() as u64
    );
    let mut tx = records.begin(owner).await?;
    tx.write(&[write(None)]).await?;
    tx.commit().await?;

    assert_eq!(service.clean(now + grace + 60_000, grace).await?, 1);
    assert!(blobs.get(&key).await?.is_none());
    Ok(())
}
