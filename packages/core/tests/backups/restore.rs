use super::*;
use crate::DomainResult;
use crate::domains::attachments::{Blob, Stored};
use crate::domains::sync::services::{OccurrenceAction, OccurrenceEdit};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_requests_start_only_one_job_per_kind() {
    let setup = setup();
    let service = Arc::new(setup.service);
    let mut source = None;
    for now in [NOON, NOON + HOUR] {
        let mut jobs = tokio::task::JoinSet::new();
        for _ in 0..12 {
            let service = service.clone();
            jobs.spawn(async move {
                match source {
                    Some(id) => service
                        .restore(user(), id, now)
                        .await
                        .map(|result| result.undo),
                    None => service.run(user(), now).await,
                }
            });
        }
        let mut taken = Vec::new();
        while let Some(result) = jobs.join_next().await {
            match result.expect("job") {
                Ok(snapshot) => taken.push(snapshot.id),
                Err(error) => assert_eq!(error.code(), RATE_LIMITED),
            }
        }
        assert_eq!(taken.len(), 1);
        source = Some(taken[0]);
    }
}

#[tokio::test]
async fn restored_completion_keeps_its_receipt_and_other_unknown_fields() {
    let setup = setup();
    let mut data = task("t1", "Exercise");
    data["due"] = json!({"date":"2026-12-20","time":null});
    data["recurrence"] = json!({"rule":"FREQ=DAILY;COUNT=4","fromCompletion":false});
    data["links"] = json!([{"app":"milestones","server":"https://plan.example","id":"exercise"}]);
    data["extra"] = json!({"future":[1,2,3]});
    push(&setup, "tasks", "t1", Some(data), 1).await;
    let id = Uuid::new_v4();
    let edit = |base| OccurrenceEdit {
        id,
        base,
        action: OccurrenceAction::Complete("2026-12-20T09:00:00".to_owned()),
    };
    let base = setup.records.status(user()).await.expect("status").seq;
    setup
        .sync
        .change_occurrence(user(), "t1", edit(base))
        .await
        .expect("complete");
    let before = live(&setup).await;
    let snapshot = setup.service.run(user(), NOON).await.expect("backup");
    setup.records.clear(user()).await.expect("clear");
    setup
        .service
        .restore(user(), snapshot.id, NOON + 1)
        .await
        .expect("restore");
    assert_eq!(live(&setup).await, before);
    let seq = setup.records.status(user()).await.expect("status").seq;
    let retry = setup
        .sync
        .change_occurrence(user(), "t1", edit(seq))
        .await
        .expect("retry");
    assert_eq!(retry.seq, seq);
    let receipt = retry.summary.expect("receipt");
    assert_eq!((receipt.id, receipt.total), (id, 1));
    assert_eq!(
        receipt.next_occurrence.expect("next").date.to_string(),
        "2026-12-21"
    );
}

struct InterruptedUpload(MemoryBlobs, Option<Arc<MemoryRecords>>);

#[async_trait::async_trait]
impl BlobStore for InterruptedUpload {
    async fn put(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<()> {
        let Some(records) = &self.1 else {
            return Err(DomainError::internal("test.upload", "offline"));
        };
        let mut transaction = records.begin(user()).await?;
        transaction
            .write(&[crate::Write {
                kind: Kind::Tasks,
                id: "t2".to_owned(),
                data: Some(task("t2", "New")),
                updated_at: NOON,
            }])
            .await?;
        transaction.commit().await?;
        self.0.put(key, bytes).await
    }

    async fn get(&self, key: &BlobKey) -> DomainResult<Option<Blob>> {
        self.0.get(key).await
    }

    async fn delete(&self, key: &BlobKey) -> DomainResult<bool> {
        self.0.delete(key).await
    }

    async fn list(&self, user: Uuid) -> DomainResult<Vec<Stored>> {
        self.0.list(user).await
    }

    async fn users(&self) -> DomainResult<Vec<Uuid>> {
        self.0.users().await
    }
}

#[tokio::test]
async fn failure_before_transaction_preserves_the_only_backup() {
    let setup = setup_with(Limits {
        keep: 1,
        storage: 1,
        ..Limits::default()
    });
    push(&setup, "tasks", "t1", Some(task("t1", "Milk")), 1).await;
    push(
        &setup,
        "attachments",
        "a1",
        Some(file_record("a1", b"hello")),
        1,
    )
    .await;
    let key = BlobKey::new(user(), "a1");
    setup
        .blobs
        .put(&key, Bytes::from_static(b"hello"))
        .await
        .expect("file");
    let before = live(&setup).await;
    let source = setup.service.run(user(), NOON).await.expect("backup");
    setup.records.clear(user()).await.expect("clear");
    setup.blobs.delete(&key).await.expect("delete");
    let interrupted = |records| {
        BackupService::new(
            Ports {
                records: setup.records.clone(),
                blobs: Arc::new(InterruptedUpload(setup.blobs.clone(), records)),
                files: Arc::new(setup.files.clone()),
                repository: Arc::new(setup.backups.clone()),
                vaults: setup.vault.clone(),
            },
            Some(setup.key.clone()),
            Limits {
                keep: 1,
                storage: 1,
                ..Limits::default()
            },
        )
    };
    interrupted(None)
        .restore(user(), source.id, NOON + 1)
        .await
        .expect_err("offline");
    assert!(live(&setup).await.is_empty());
    assert_eq!(
        setup
            .service
            .overview(user())
            .await
            .expect("overview")
            .snapshots,
        vec![source.clone()]
    );
    let changed = interrupted(Some(setup.records.clone()))
        .restore(user(), source.id, NOON + 2)
        .await
        .expect_err("a concurrent sync would be missing from undo");
    assert_eq!(changed.code(), "BACKUP_ACCOUNT_CHANGED");
    assert_eq!(
        live(&setup).await,
        vec![(Kind::Tasks, "t2".to_owned(), task("t2", "New"))]
    );
    let result = setup
        .service
        .restore(user(), source.id, NOON + 3)
        .await
        .expect("retry");
    assert_eq!(live(&setup).await, before);
    assert_eq!(
        setup
            .service
            .overview(user())
            .await
            .expect("overview")
            .snapshots,
        vec![result.undo, source]
    );
}

#[tokio::test]
async fn immediate_undo_is_allowed_once_per_restore_interval() {
    let setup = setup_with(Limits {
        keep: 1,
        ..Limits::default()
    });
    let source = setup.service.run(user(), NOON).await.expect("backup");
    push(&setup, "tasks", "t1", Some(task("t1", "Milk")), 1).await;
    let before = live(&setup).await;
    let restore = setup
        .service
        .restore(user(), source.id, NOON + 1)
        .await
        .expect("restore");
    assert!(live(&setup).await.is_empty());
    let undo = setup
        .service
        .restore(user(), restore.undo.id, NOON + 2)
        .await
        .expect("undo");
    assert_eq!(live(&setup).await, before);
    // Retention removes the earlier snapshots but cannot reset either cooldown.
    setup
        .service
        .configure(user(), settings(Schedule::Off, "UTC", 1), NOON + 3)
        .await
        .expect("prune");
    let manual = setup
        .service
        .run(user(), NOON + 3)
        .await
        .expect_err("manual cooldown");
    assert_eq!(manual.code(), RATE_LIMITED);
    let error = setup
        .service
        .restore(user(), undo.undo.id, NOON + 3)
        .await
        .expect_err("limited");
    assert_eq!(error.code(), RATE_LIMITED);
    setup
        .service
        .restore(user(), undo.undo.id, NOON + HOUR)
        .await
        .expect("later");
}

#[tokio::test]
async fn restore_reserves_all_missing_files_before_writing_any() {
    let setup = setup_with(Limits {
        attachment_quota: 10,
        ..Limits::default()
    });
    push(&setup, "tasks", "t1", Some(task("t1", "Work")), 1).await;
    for id in ["a", "b"] {
        push(
            &setup,
            "attachments",
            id,
            Some(file_record(id, b"hello")),
            1,
        )
        .await;
        setup
            .attachments
            .upload(user(), id, Bytes::from_static(b"hello"), None)
            .await
            .expect("file");
    }
    let source = setup.service.run(user(), NOON).await.expect("backup");
    for id in ["a", "b"] {
        setup.attachments.delete(user(), id).await.expect("delete");
    }
    let existing = BlobKey::new(user(), "other");
    setup
        .blobs
        .put(&existing, Bytes::from_static(b"keep"))
        .await
        .expect("original");
    let error = setup
        .service
        .restore(user(), source.id, NOON + 1)
        .await
        .expect_err("full");
    assert_eq!(error.code(), crate::QUOTA_EXCEEDED);
    assert_eq!(setup.blobs.count(), 1);
    assert!(setup.blobs.delete(&existing).await.expect("free space"));
    setup
        .service
        .restore(user(), source.id, NOON + 2)
        .await
        .expect("retry");
    assert_eq!(setup.blobs.count(), 2);
}

#[tokio::test]
async fn cleanup_keeps_the_readable_copy_until_attachment_bytes_are_sealed() {
    let setup = setup();
    let data = file_record("a1", b"hello");
    push(&setup, "attachments", "a1", Some(data.clone()), 1).await;
    setup
        .attachments
        .upload(user(), "a1", Bytes::from_static(b"hello"), None)
        .await
        .expect("upload");
    let old = setup.service.run(user(), NOON).await.expect("readable");
    setup.vault.set(Some(kid()));
    push(
        &setup,
        "attachments",
        "a1",
        Some(envelope("attachments", "a1", &data)),
        2,
    )
    .await;
    for remove in [false, true] {
        if remove {
            setup
                .blobs
                .delete(&BlobKey::new(user(), "a1"))
                .await
                .expect("remove file");
        }
        let error = setup
            .service
            .delete_readable(user(), NOON + HOUR)
            .await
            .expect_err("file pending");
        assert_eq!(error.code(), "BACKUP_ENCRYPTION_PENDING");
        assert_eq!(
            setup
                .service
                .overview(user())
                .await
                .expect("overview")
                .snapshots[0]
                .id,
            old.id
        );
        assert_eq!(setup.files.list(user()).await.expect("files").len(), 1);
    }
}
