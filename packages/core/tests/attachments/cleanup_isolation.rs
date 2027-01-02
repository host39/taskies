use std::sync::Arc;

use async_trait::async_trait;
use bytes::Bytes;
use uuid::Uuid;

use crate::testing::e2ee::FixedVault;
use crate::testing::{MemoryBackups, MemoryBlobs, MemoryRecords};
use crate::{
    AttachmentService, BackupService, Blob, BlobKey, BlobStore, CleanupReport, DomainError,
    DomainResult, Limits, Ports, Stored,
};

const BROKEN: Uuid = Uuid::from_u128(1);
const HEALTHY: Uuid = Uuid::from_u128(2);
const FAILURE: &str = "FIXTURE_STORAGE_FAILED";

#[derive(Clone, Copy, PartialEq)]
enum Step {
    List,
    Temporary,
    Delete,
}

struct FailingStorage {
    files: MemoryBlobs,
    step: Step,
}

impl FailingStorage {
    fn check(&self, user: Uuid, step: Step) -> DomainResult<()> {
        if user == BROKEN && step == self.step {
            return Err(DomainError::business_rule(
                "Fixture storage failure",
                FAILURE,
            ));
        }
        Ok(())
    }
}

#[async_trait]
impl BlobStore for FailingStorage {
    async fn put(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<()> {
        self.files.put(key, bytes).await
    }

    async fn put_if_absent(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<bool> {
        self.files.put_if_absent(key, bytes).await
    }

    async fn get(&self, key: &BlobKey) -> DomainResult<Option<Blob>> {
        self.files.get(key).await
    }

    async fn delete(&self, key: &BlobKey) -> DomainResult<bool> {
        self.check(key.user, Step::Delete)?;
        self.files.delete(key).await
    }

    async fn list(&self, user: Uuid) -> DomainResult<Vec<Stored>> {
        self.check(user, Step::List)?;
        self.files.list(user).await
    }

    async fn users(&self) -> DomainResult<Vec<Uuid>> {
        self.files.users().await
    }

    async fn clean_temporary(&self, user: Uuid) -> DomainResult<u64> {
        self.check(user, Step::Temporary)?;
        Ok(0)
    }
}

async fn fixture(step: Step) -> Arc<FailingStorage> {
    let files = MemoryBlobs::default();
    for (name, at) in [("expired", 0), ("recent", 900)] {
        files.set_now(at);
        for user in [BROKEN, HEALTHY] {
            files
                .put(&BlobKey::new(user, name), Bytes::from_static(b"file"))
                .await
                .unwrap();
        }
    }
    Arc::new(FailingStorage { files, step })
}

async fn assert_continued(report: CleanupReport, storage: &FailingStorage) {
    assert_eq!(report.deleted, 1);
    assert!(report.blocked.is_none());
    assert_eq!(report.failures.len(), 1);
    assert_eq!(report.failures[0].0, BROKEN);
    assert_eq!(report.failures[0].1.code(), FAILURE);
    assert!(
        storage
            .get(&BlobKey::new(BROKEN, "expired"))
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        storage
            .get(&BlobKey::new(HEALTHY, "expired"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        storage
            .get(&BlobKey::new(HEALTHY, "recent"))
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn attachment_cleanup_continues_after_an_account_fails() {
    for step in [Step::List, Step::Temporary, Step::Delete] {
        let files = fixture(step).await;
        let service =
            AttachmentService::new(Arc::new(MemoryRecords::default()), files.clone(), 32_000);
        assert_continued(service.clean(1_000, 600).await.unwrap(), files.as_ref()).await;
    }
}

#[tokio::test]
async fn backup_cleanup_continues_after_an_account_fails() {
    for step in [Step::List, Step::Temporary, Step::Delete] {
        let files = fixture(step).await;
        let service = BackupService::new(
            Ports {
                records: Arc::new(MemoryRecords::default()),
                blobs: Arc::new(MemoryBlobs::default()),
                files: files.clone(),
                repository: Arc::new(MemoryBackups::default()),
                vaults: Arc::new(FixedVault::default()),
            },
            None,
            Limits::default(),
        );
        assert_continued(service.clean(1_000, 600).await.unwrap(), files.as_ref()).await;
    }
}

#[tokio::test]
async fn a_failed_scan_does_not_inflate_the_cleanup_budget() {
    let files = fixture(Step::List).await;
    files
        .delete(&BlobKey::new(HEALTHY, "recent"))
        .await
        .unwrap();
    let service = AttachmentService::new(Arc::new(MemoryRecords::default()), files.clone(), 32_000);
    let report = service.clean(1_000, 600).await.unwrap();
    assert_eq!(report.deleted, 0);
    assert_eq!(
        report.blocked.expect("over budget").code(),
        "STORAGE_CLEANUP_LIMIT"
    );
    assert_eq!(report.failures.len(), 1);
    assert_eq!(report.failures[0].0, BROKEN);
    assert!(
        files
            .get(&BlobKey::new(HEALTHY, "expired"))
            .await
            .unwrap()
            .is_some()
    );
}
