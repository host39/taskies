use std::sync::Arc;

use bytes::Bytes;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::*;
use crate::domains::sync::{Change, SyncService};
use crate::shared::errors::DomainError;
use crate::testing::e2ee::{FixedVault, envelope, kid};
use crate::testing::{MemoryBlobs, MemoryRecords};

const FILE_BYTES: u64 = 60;
const QUOTA: u64 = 2 * FILE_BYTES - 1;

struct Setup {
    sync: SyncService,
    service: AttachmentService,
    blobs: MemoryBlobs,
}

fn setup() -> Setup {
    setup_with_quota(QUOTA)
}

fn setup_with_quota(quota: u64) -> Setup {
    let records = Arc::new(MemoryRecords::default());
    let blobs = MemoryBlobs::default();
    let vault = Arc::new(FixedVault::default());
    vault.set(Some(kid()));
    Setup {
        sync: SyncService::new(records.clone()).vaults(vault),
        service: AttachmentService::new(records, Arc::new(blobs.clone()), quota),
        blobs,
    }
}

fn user(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

fn record(id: &str) -> Value {
    envelope("attachments", id, &json!({ "id": id }))
}

/// A file with the sealed header shape the attachment service checks.
fn sealed(size: u64) -> Bytes {
    let mut bytes = b"RSF1".to_vec();
    bytes.resize(usize::try_from(size).expect("fits"), 7);
    Bytes::from(bytes)
}

async fn push(setup: &Setup, owner: Uuid, id: &str, data: Option<Value>) {
    let updated_at = if data.is_some() { 1 } else { 2 };
    push_at(setup, owner, id, data, updated_at).await;
}

async fn push_at(setup: &Setup, owner: Uuid, id: &str, data: Option<Value>, updated_at: i64) {
    let change = Change {
        source_list: None,
        kind: "attachments".to_owned(),
        id: id.to_owned(),
        updated_at,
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
    push(&setup, user(1), "a1", Some(record("a1"))).await;
    let bytes = sealed(FILE_BYTES);
    let uploaded = setup
        .service
        .upload(user(1), "a1", bytes.clone(), None)
        .await
        .expect("stored");
    assert_eq!(uploaded.size, FILE_BYTES);
    let (attachment, blob) = setup.service.download(user(1), "a1").await.expect("found");
    assert_eq!(attachment.mime_type, "application/octet-stream");
    assert_eq!(blob.size, FILE_BYTES);
    assert_eq!(body(blob).await, bytes);
}

#[tokio::test]
async fn needs_a_live_record_of_the_same_user() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1"))).await;
    let other = setup
        .service
        .upload(user(2), "a1", sealed(FILE_BYTES), None)
        .await
        .expect_err("not theirs");
    assert!(matches!(other, DomainError::EntityNotFound { .. }));
    setup
        .service
        .upload(user(1), "a1", sealed(FILE_BYTES), None)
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
    push(&setup, user(1), "a1", Some(record("a1"))).await;
    let bytes = sealed(FILE_BYTES);
    let mut short = setup
        .service
        .begin_upload(user(1), "a1", Some(FILE_BYTES))
        .await
        .expect("start");
    short
        .write(&bytes[..bytes.len() - 1])
        .await
        .expect("partial write");
    assert_eq!(
        short
            .finish(None)
            .await
            .expect_err("declared size mismatch")
            .code(),
        CHECKSUM_MISMATCH
    );
    let wrong = "0".repeat(64);
    assert_eq!(
        setup
            .service
            .upload(user(1), "a1", bytes.clone(), Some(&wrong))
            .await
            .expect_err("checksum mismatch")
            .code(),
        CHECKSUM_MISMATCH
    );
    let header = hex(&Sha256::digest(&bytes)).to_uppercase();
    assert!(
        setup
            .service
            .upload(user(1), "a1", bytes, Some(&header))
            .await
            .is_ok()
    );
    assert_eq!(setup.blobs.count(), 1);
}

#[tokio::test]
async fn refuses_files_over_the_size_limit() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1"))).await;
    let bytes = Bytes::from(vec![0; usize::try_from(max_upload()).expect("fits") + 1]);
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
    push(&setup, user(1), "a1", Some(record("a1"))).await;
    push(&setup, user(1), "a2", Some(record("a2"))).await;
    let upload = |id: &'static str| setup.service.upload(user(1), id, sealed(FILE_BYTES), None);
    upload("a1").await.expect("fits");
    // Uploading the same file again replaces it and still fits.
    upload("a1").await.expect("replaces");
    let error = upload("a2").await.expect_err("full");
    assert_eq!(error.code(), QUOTA_EXCEEDED);
    assert_eq!(error.context()["used"], json!(FILE_BYTES));
    // Another user has a quota of their own.
    push(&setup, user(2), "a2", Some(record("a2"))).await;
    assert!(
        setup
            .service
            .upload(user(2), "a2", sealed(FILE_BYTES), None)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn deletes_only_existing_files() {
    let setup = setup();
    push(&setup, user(1), "a1", Some(record("a1"))).await;
    setup
        .service
        .upload(user(1), "a1", sealed(FILE_BYTES), None)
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
    let setup = setup_with_quota(4 * FILE_BYTES);
    for id in ["live", "deleted", "young", "rewritten"] {
        push(&setup, user(1), id, Some(record(id))).await;
        setup
            .service
            .upload(user(1), id, sealed(FILE_BYTES), None)
            .await
            .expect("stored");
    }
    push_at(&setup, user(1), "deleted", None, 200).await;
    push_at(&setup, user(1), "rewritten", None, 20).await;
    push_at(&setup, user(1), "young", None, 500).await;
    setup.blobs.set_now(500);
    let rewritten = BlobKey::new(user(1), "rewritten");
    setup
        .blobs
        .put(&rewritten, sealed(FILE_BYTES))
        .await
        .expect("rewritten later");
    setup
        .blobs
        .put(&BlobKey::new(user(2), "missing"), sealed(FILE_BYTES))
        .await
        .expect("no record");

    let deleted = setup
        .service
        .clean(1_000, 600)
        .await
        .expect("cleaned")
        .deleted;
    assert_eq!(deleted, 1, "only the old file of a tombstone");
    let deleted = setup
        .service
        .clean(1_100, 600)
        .await
        .expect("cleaned")
        .deleted;
    assert_eq!(
        deleted, 2,
        "the young tombstone and the file without a record"
    );
    assert_eq!(setup.blobs.count(), 2);
    assert!(setup.blobs.get(&rewritten).await.expect("get").is_some());
    assert!(setup.service.download(user(1), "live").await.is_ok());
}

mod e2ee {
    use super::*;

    /// A setup with an encrypted attachment record `a1`, and room for `quota` bytes.
    async fn encrypted(quota: u64) -> Setup {
        let setup = setup_with_quota(quota);
        push(&setup, user(1), "a1", Some(record("a1"))).await;
        setup
    }

    #[tokio::test]
    async fn encrypted_files_need_no_size_or_checksum_in_the_record() {
        let setup = encrypted(1024).await;
        let bytes = sealed(60);
        let checksum = hex(&Sha256::digest(&bytes));
        let stored = setup
            .service
            .upload(user(1), "a1", bytes.clone(), Some(&checksum))
            .await
            .expect("uploaded");
        assert_eq!(stored.size, 60);
        // The header still guards the upload in transit.
        let error = setup
            .service
            .upload(user(1), "a1", bytes, Some(&"0".repeat(64)))
            .await
            .expect_err("wrong checksum");
        assert_eq!(error.code(), CHECKSUM_MISMATCH);
        // The quota counts what is stored.
        let error = setup
            .service
            .upload(user(1), "a1", sealed(1025), None)
            .await
            .expect_err("full");
        assert_eq!(error.code(), QUOTA_EXCEEDED);
    }

    #[tokio::test]
    async fn encrypted_records_refuse_plaintext_files() {
        let setup = encrypted(1024).await;
        for bytes in [vec![b'x'; 60], b"RSF1".to_vec()] {
            let error = setup
                .service
                .upload(user(1), "a1", Bytes::from(bytes), None)
                .await
                .expect_err("plaintext");
            assert_eq!(error.code(), CHECKSUM_MISMATCH);
        }
    }

    #[tokio::test]
    async fn encrypted_downloads_reveal_no_name_or_type() {
        let setup = encrypted(1024).await;
        setup
            .service
            .upload(user(1), "a1", sealed(60), None)
            .await
            .expect("uploaded");
        let (info, blob) = setup.service.download(user(1), "a1").await.expect("file");
        assert_eq!(info.name, "a1.bin");
        assert_eq!(info.mime_type, "application/octet-stream");
        assert_eq!(body(blob).await, sealed(60).to_vec());
    }

    #[tokio::test]
    async fn the_largest_file_fits_once_encrypted() {
        let setup = encrypted(2 * max_upload()).await;
        let stored = setup
            .service
            .upload(user(1), "a1", sealed(max_upload()), None)
            .await;
        assert!(stored.is_ok());
        let error = setup
            .service
            .upload(user(1), "a1", sealed(max_upload() + 1), None)
            .await
            .expect_err("too large");
        assert_eq!(error.code(), TOO_LARGE);
    }
}

#[path = "../../../tests/attachments/vault_reset.rs"]
mod vault_reset;
