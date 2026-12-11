use std::sync::Arc;

use bytes::Bytes;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::*;
use crate::domains::sync::{Change, SyncService};
use crate::shared::errors::DomainError;
use crate::testing::e2ee::FixedVault;
use crate::testing::{MemoryBlobs, MemoryRecords};

const QUOTA: u64 = 10;

struct Setup {
    sync: SyncService,
    service: AttachmentService,
    blobs: MemoryBlobs,
    /// The key vault the sync service reads: none until a test turns encryption on.
    vault: Arc<FixedVault>,
}

fn setup() -> Setup {
    let records = Arc::new(MemoryRecords::default());
    let blobs = MemoryBlobs::default();
    let vault = Arc::new(FixedVault::default());
    Setup {
        sync: SyncService::new(records.clone()).vaults(vault.clone()),
        service: AttachmentService::new(records, Arc::new(blobs.clone()), QUOTA),
        blobs,
        vault,
    }
}

fn user(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

fn record(id: &str, bytes: &[u8]) -> Value {
    json!({
        "id": id, "taskId": "t1", "name": "note.txt", "mimeType": "text/plain",
        "size": bytes.len(), "sha256": hex(&Sha256::digest(bytes)),
        "createdAt": 1, "updatedAt": 1
    })
}

async fn push(setup: &Setup, owner: Uuid, id: &str, data: Option<Value>) {
    let change = Change {
        kind: "attachments".to_owned(),
        id: id.to_owned(),
        // A deletion comes later than the record it deletes.
        updated_at: if data.is_some() { 1 } else { 2 },
        data,
        base: None,
    };
    setup
        .sync
        .write(owner, vec![change])
        .await
        .expect("record stored");
}

async fn body(blob: Blob) -> Vec<u8> {
    let mut stream = blob.body;
    let mut bytes = Vec::new();
    while let Some(chunk) = std::future::poll_fn(|context| stream.as_mut().poll_next(context)).await
    {
        bytes.extend_from_slice(&chunk.expect("chunk"));
    }
    bytes
}

#[tokio::test]
async fn uploads_and_downloads_a_file_of_a_synced_record() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1", b"hello"))).await;
    let uploaded = setup
        .service
        .upload(user(1), "a1", Bytes::from_static(b"hello"), None)
        .await
        .expect("stored");
    assert_eq!(uploaded.size, 5);
    let (attachment, blob) = setup.service.download(user(1), "a1").await.expect("found");
    assert_eq!(attachment.mime_type, "text/plain");
    assert_eq!(blob.size, 5);
    assert_eq!(body(blob).await, b"hello");
}

#[tokio::test]
async fn needs_a_live_record_of_the_same_user() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1", b"hello"))).await;
    let other = setup
        .service
        .upload(user(2), "a1", Bytes::from_static(b"hello"), None)
        .await
        .expect_err("not theirs");
    assert!(matches!(other, DomainError::EntityNotFound { .. }));
    setup
        .service
        .upload(user(1), "a1", Bytes::from_static(b"hello"), None)
        .await
        .expect("stored");
    assert!(matches!(
        setup.service.download(user(2), "a1").await.err(),
        Some(DomainError::EntityNotFound { .. })
    ));
    push(&setup, user(1), "a1", None).await;
    assert!(matches!(
        setup.service.download(user(1), "a1").await.err(),
        Some(DomainError::EntityNotFound { .. })
    ));
}

#[tokio::test]
async fn verifies_size_and_checksum() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1", b"hello"))).await;
    for (bytes, header) in [
        (&b"hell"[..], None),
        (&b"jello"[..], None),
        (&b"hello"[..], Some("0".repeat(64))),
    ] {
        let error = setup
            .service
            .upload(
                user(1),
                "a1",
                Bytes::copy_from_slice(bytes),
                header.as_deref(),
            )
            .await
            .expect_err("mismatch");
        assert_eq!(error.code(), CHECKSUM_MISMATCH);
    }
    let header = hex(&Sha256::digest(b"hello")).to_uppercase();
    assert!(
        setup
            .service
            .upload(user(1), "a1", Bytes::from_static(b"hello"), Some(&header))
            .await
            .is_ok()
    );
    assert_eq!(setup.blobs.count(), 1);
}

#[tokio::test]
async fn refuses_files_over_the_size_limit() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1", b"123"))).await;
    let bytes = Bytes::from(vec![
        0;
        usize::try_from(taskies_domain::attachment::MAX_SIZE)
            .expect("fits")
            + 1
    ]);
    let error = setup
        .service
        .upload(user(1), "a1", bytes, None)
        .await
        .expect_err("too large");
    assert_eq!(error.code(), TOO_LARGE);
}

#[tokio::test]
async fn keeps_each_user_within_the_quota() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1", b"123456"))).await;
    push(&setup, user(1), "a2", Some(record("a2", b"abcdef"))).await;
    let upload = |id: &'static str, bytes: &'static [u8]| {
        setup
            .service
            .upload(user(1), id, Bytes::from_static(bytes), None)
    };
    upload("a1", b"123456").await.expect("fits");
    // Uploading the same file again replaces it and still fits.
    upload("a1", b"123456").await.expect("replaces");
    let error = upload("a2", b"abcdef").await.expect_err("full");
    assert_eq!(error.code(), QUOTA_EXCEEDED);
    assert_eq!(error.context()["used"], json!(6));
    // Another user has a quota of their own.
    push(&setup, user(2), "a2", Some(record("a2", b"abcdef"))).await;
    assert!(
        setup
            .service
            .upload(user(2), "a2", Bytes::from_static(b"abcdef"), None)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn deletes_only_existing_files() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1", b"hello"))).await;
    setup
        .service
        .upload(user(1), "a1", Bytes::from_static(b"hello"), None)
        .await
        .expect("stored");
    assert!(matches!(
        setup.service.delete(user(2), "a1").await.err(),
        Some(DomainError::EntityNotFound { .. })
    ));
    setup.service.delete(user(1), "a1").await.expect("deleted");
    assert_eq!(setup.blobs.count(), 0);
}

#[tokio::test]
async fn cleans_files_of_deleted_or_missing_records_after_the_grace_period() {
    let setup = setup();
    for id in ["live", "deleted", "young"] {
        push(&setup, user(1), id, Some(record(id, b"x"))).await;
        setup
            .service
            .upload(user(1), id, Bytes::from_static(b"x"), None)
            .await
            .expect("stored");
    }
    setup.blobs.set_now(500);
    push(&setup, user(1), "young", None).await;
    setup
        .blobs
        .put(&BlobKey::new(user(1), "young"), Bytes::from_static(b"x"))
        .await
        .expect("rewritten later");
    push(&setup, user(1), "deleted", None).await;
    setup
        .blobs
        .put(&BlobKey::new(user(2), "missing"), Bytes::from_static(b"x"))
        .await
        .expect("no record");

    let deleted = setup.service.clean(1_000, 600).await.expect("cleaned");
    assert_eq!(deleted, 1, "only the old file of a tombstone");
    let deleted = setup.service.clean(1_100, 600).await.expect("cleaned");
    assert_eq!(
        deleted, 2,
        "the young tombstone and the file without a record"
    );
    assert_eq!(setup.blobs.count(), 1);
    assert!(setup.service.download(user(1), "live").await.is_ok());
}

mod e2ee {
    use super::*;
    use crate::testing::e2ee::{envelope, kid};

    /// Turns encryption on and stores an encrypted attachment record whose file has `size`
    /// bytes once encrypted.
    async fn encrypted(setup: &Setup, id: &str, size: u64) {
        setup.vault.set(Some(kid()));
        let changes = vec![Change {
            kind: "attachments".to_owned(),
            id: id.to_owned(),
            data: Some(envelope(
                "attachments",
                id,
                &json!({ "id": id }),
                Some(size),
            )),
            updated_at: 1,
            base: None,
        }];
        setup.sync.write(user(1), changes).await.expect("stored");
    }

    /// `size` bytes that start like an encrypted file.
    fn sealed(size: usize) -> Bytes {
        let mut bytes = b"TKE1".to_vec();
        bytes.resize(size, 7);
        Bytes::from(bytes)
    }

    /// A setup whose quota fits a few encrypted files.
    fn roomy() -> Setup {
        let records = Arc::new(MemoryRecords::default());
        let blobs = MemoryBlobs::default();
        let vault = Arc::new(FixedVault::default());
        Setup {
            sync: SyncService::new(records.clone()).vaults(vault.clone()),
            service: AttachmentService::new(records, Arc::new(blobs.clone()), 1024),
            blobs,
            vault,
        }
    }

    #[tokio::test]
    async fn encrypted_files_are_checked_by_size_only() {
        let setup = roomy();
        encrypted(&setup, "a1", 50).await;
        let bytes = sealed(50);
        let checksum = hex(&Sha256::digest(&bytes));
        let stored = setup
            .service
            .upload(user(1), "a1", bytes.clone(), Some(&checksum))
            .await
            .expect("uploaded");
        assert_eq!(stored.size, 50);
        let error = setup
            .service
            .upload(user(1), "a1", sealed(49), None)
            .await
            .expect_err("wrong size");
        assert_eq!(error.code(), CHECKSUM_MISMATCH);
        // The header still guards the upload in transit.
        let error = setup
            .service
            .upload(user(1), "a1", bytes, Some(&"0".repeat(64)))
            .await
            .expect_err("wrong checksum");
        assert_eq!(error.code(), CHECKSUM_MISMATCH);
    }

    #[tokio::test]
    async fn encrypted_records_refuse_plaintext_files() {
        let setup = roomy();
        encrypted(&setup, "a1", 50).await;
        let error = setup
            .service
            .upload(user(1), "a1", Bytes::from(vec![b'x'; 50]), None)
            .await
            .expect_err("plaintext");
        assert_eq!(error.code(), CHECKSUM_MISMATCH);
    }

    #[tokio::test]
    async fn encrypted_downloads_reveal_no_name_or_type() {
        let setup = roomy();
        encrypted(&setup, "a1", 50).await;
        setup
            .service
            .upload(user(1), "a1", sealed(50), None)
            .await
            .expect("uploaded");
        let (info, blob) = setup.service.download(user(1), "a1").await.expect("file");
        assert_eq!(info.name, "a1.bin");
        assert_eq!(info.mime_type, "application/octet-stream");
        assert_eq!(info.sha256, None);
        assert_eq!(body(blob).await, sealed(50).to_vec());
    }

    #[tokio::test]
    async fn encrypted_files_may_exceed_the_limit_by_the_overhead() {
        let setup = setup();
        let max = taskies_crypto::blob::sealed_size(taskies_domain::attachment::MAX_SIZE);
        encrypted(&setup, "a1", max).await;
        let over = Bytes::from(vec![0; usize::try_from(max).expect("fits") + 1]);
        let error = setup
            .service
            .upload(user(1), "a1", over, None)
            .await
            .expect_err("too large");
        assert_eq!(error.code(), TOO_LARGE);
    }
}
