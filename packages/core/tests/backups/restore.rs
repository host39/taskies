use super::*;
use crate::DomainResult;
use crate::domains::attachments::{Blob, Stored};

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
    // The device writes the receipt inside the encrypted record.
    data["occurrenceReceipt"] = json!({
        "summary": {
            "id": Uuid::new_v4(), "total": 1, "version": 1,
            "nextOccurrence": { "date": "2026-12-21", "time": null },
            "lastCompletedAt": NOON
        }
    });
    let sealed = envelope("tasks", "t1", &data);
    push(&setup, "tasks", "t1", Some(sealed.clone()), 1).await;
    let snapshot = setup.service.run(user(), NOON).await.expect("backup");
    setup.records.clear(user()).await.expect("clear");
    setup
        .service
        .restore(user(), snapshot.id, NOON + 1)
        .await
        .expect("restore");
    assert_eq!(
        live(&setup).await,
        vec![(Kind::Tasks, "t1".to_owned(), sealed)]
    );
}

enum Interrupt {
    Offline,
    Sync(Arc<MemoryRecords>),
    Rotate(Arc<FixedVault>),
    RemoveSource(MemoryBackups, Uuid),
}

struct InterruptedUpload(MemoryBlobs, Interrupt);

#[async_trait::async_trait]
impl BlobStore for InterruptedUpload {
    async fn put(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<()> {
        match &self.1 {
            Interrupt::Offline => return Err(DomainError::internal("test.upload", "offline")),
            Interrupt::Sync(records) => {
                let mut transaction = records.begin(user()).await?;
                transaction
                    .write(&[crate::Write {
                        kind: Kind::Tasks,
                        id: "t2".to_owned(),
                        data: Some(envelope("tasks", "t2", &task("t2", "New"))),
                        updated_at: NOON,
                    }])
                    .await?;
                transaction.commit().await?;
            }
            Interrupt::Rotate(vault) => vault.set(Some("AQEBAQEBAQEBAQEBAQEBAQ".to_owned())),
            Interrupt::RemoveSource(backups, id) => backups.remove(user(), *id).await?,
        }
        self.0.put(key, bytes).await
    }

    async fn put_if_absent(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<bool> {
        self.0.put_if_absent(key, bytes).await
    }

    async fn get(&self, key: &BlobKey) -> DomainResult<Option<Blob>> {
        self.0.get(key).await
    }

    async fn delete(&self, key: &BlobKey) -> DomainResult<bool> {
        if matches!(self.1, Interrupt::Offline) {
            return Err(DomainError::internal("test.delete", "offline"));
        }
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
    push_task(&setup, "t1", "Milk", 1).await;
    upload_file(&setup, "a1").await;
    let key = BlobKey::new(user(), "a1");
    let before = live(&setup).await;
    let source = setup.service.run(user(), NOON).await.expect("backup");
    setup.records.clear(user()).await.expect("clear");
    setup.blobs.delete(&key).await.expect("delete");
    let interrupted = |event| {
        BackupService::new(
            Ports {
                records: setup.records.clone(),
                blobs: Arc::new(InterruptedUpload(setup.blobs.clone(), event)),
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
    interrupted(Interrupt::Offline)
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
    let changed = interrupted(Interrupt::Sync(setup.records.clone()))
        .restore(user(), source.id, NOON + 2)
        .await
        .expect_err("a concurrent sync would be missing from undo");
    assert_eq!(changed.code(), "BACKUP_ACCOUNT_CHANGED");
    assert_eq!(
        live(&setup).await,
        vec![(
            Kind::Tasks,
            "t2".to_owned(),
            envelope("tasks", "t2", &task("t2", "New"))
        )]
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
async fn rotation_or_reset_during_undo_cannot_repopulate_an_empty_account() {
    let setup = setup();
    push_task(&setup, "t1", "Milk", 1).await;
    let source = setup.service.run(user(), NOON).await.expect("backup");
    setup.records.clear(user()).await.expect("clear");
    for event in [
        Interrupt::Rotate(setup.vault.clone()),
        Interrupt::RemoveSource(setup.backups.clone(), source.id),
    ] {
        let service = BackupService::new(
            Ports {
                records: setup.records.clone(),
                blobs: Arc::new(setup.blobs.clone()),
                files: Arc::new(InterruptedUpload(setup.files.clone(), event)),
                repository: Arc::new(setup.backups.clone()),
                vaults: setup.vault.clone(),
            },
            Some(setup.key.clone()),
            Limits::default(),
        );
        let error = service
            .restore(user(), source.id, NOON + HOUR)
            .await
            .expect_err("changed");
        assert_eq!(error.code(), "BACKUP_ACCOUNT_CHANGED");
        assert!(live(&setup).await.is_empty());
        assert_eq!(setup.files.count(), 1);
    }
    assert!(
        setup
            .backups
            .list(user())
            .await
            .expect("backups")
            .is_empty()
    );
}

#[tokio::test]
async fn immediate_undo_is_allowed_once_per_restore_interval() {
    let setup = setup_with(Limits {
        keep: 1,
        ..Limits::default()
    });
    let source = setup.service.run(user(), NOON).await.expect("backup");
    push_task(&setup, "t1", "Milk", 1).await;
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
        attachment_quota: 2 * taskies_crypto::sealed_size(5),
        ..Limits::default()
    });
    push_task(&setup, "t1", "Work", 1).await;
    for id in ["a", "b"] {
        upload_file(&setup, id).await;
    }
    let source = setup.service.run(user(), NOON).await.expect("backup");
    for id in ["a", "b"] {
        setup.attachments.delete(user(), id).await.expect("delete");
    }
    let existing = BlobKey::new(user(), "other");
    setup
        .blobs
        .put(&existing, Bytes::from(file("other", b"keep")))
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
async fn unsealed_files_block_manual_backups_and_restore_undo_copies() {
    let setup = setup();
    upload_file(&setup, "a1").await;
    let source = setup.service.run(user(), NOON).await.expect("backup");
    let key = BlobKey::new(user(), "a1");
    setup
        .blobs
        .put(&key, Bytes::from_static(b"not encrypted"))
        .await
        .expect("file");
    let before = live(&setup).await;
    let error = setup
        .service
        .run(user(), NOON + HOUR)
        .await
        .expect_err("unsealed");
    assert_eq!(error.code(), "BACKUP_ENCRYPTION_PENDING");
    let error = setup
        .service
        .restore(user(), source.id, NOON + HOUR)
        .await
        .expect_err("unsealed undo");
    assert_eq!(error.code(), "BACKUP_ENCRYPTION_PENDING");
    assert_eq!(live(&setup).await, before);
    assert_eq!(setup.files.count(), 1);
    // Even after the metadata is gone, reusing a leftover plaintext file must fail.
    setup.records.clear(user()).await.expect("clear");
    let error = setup
        .service
        .restore(user(), source.id, NOON + HOUR)
        .await
        .expect_err("unsealed leftover");
    assert_eq!(error.code(), "BACKUP_ENCRYPTION_PENDING");
    assert!(live(&setup).await.is_empty());
    assert_eq!(setup.files.count(), 1);
    setup.blobs.delete(&key).await.expect("remove file");
    setup
        .service
        .restore(user(), source.id, NOON + HOUR)
        .await
        .expect("retry");
    assert_eq!(live(&setup).await, before);
}

#[tokio::test]
async fn unsealed_rows_block_snapshots_and_restore_undo_copies() {
    let setup = setup();
    let source = setup.service.run(user(), NOON).await.expect("backup");
    for data in [task("t1", "Private"), json!({"sealed": "invalid"})] {
        let mut transaction = setup.records.begin(user()).await.expect("begin");
        transaction
            .write(&[crate::Write {
                kind: Kind::Tasks,
                id: "t1".to_owned(),
                data: Some(data),
                updated_at: 1,
            }])
            .await
            .expect("invalid stored record");
        transaction.commit().await.expect("commit");
        let before = live(&setup).await;
        let error = setup
            .service
            .run(user(), NOON + HOUR)
            .await
            .expect_err("unsealed");
        assert_eq!(error.code(), "BACKUP_ENCRYPTION_PENDING");
        let error = setup
            .service
            .restore(user(), source.id, NOON + HOUR)
            .await
            .expect_err("unsealed undo");
        assert_eq!(error.code(), "BACKUP_ENCRYPTION_PENDING");
        assert_eq!(live(&setup).await, before);
        assert_eq!(setup.files.count(), 1);
        assert_eq!(
            setup.backups.list(user()).await.expect("backups"),
            vec![source.clone()]
        );
    }
}

#[tokio::test]
async fn malformed_or_readable_archives_cannot_replace_the_account() {
    let setup = setup();
    let source = setup.service.run(user(), NOON).await.expect("backup");
    push_task(&setup, "t1", "Keep", 1).await;
    let before = live(&setup).await;
    let public = taskies_backup::recipient(&setup.key).expect("recipient");
    let file_id = BlobKey::new(user(), "a1").name().to_owned();
    let data = envelope("attachments", "a1", &file_record("a1", b"hello"));
    let attachment = json!({
        "id": "attachments:a1", "kind": "attachments", "record": "a1", "updatedAt": 1, "data": data
    });
    let plain = task("t1", "Private");
    let row = json!({
        "id": "tasks:t1", "kind": "tasks", "record": "t1", "updatedAt": 1, "data": plain
    });
    let readable_file = taskies_backup::Attachment {
        id: file_id.clone(),
        name: format!("{file_id}.bin"),
        mime_type: "application/octet-stream".to_owned(),
        bytes: b"unsealed".to_vec(),
    };
    for (raw, files) in [
        (json!({"tasks": [plain]}), vec![]),
        (json!({"sealed": [row]}), vec![]),
        (json!({"sealed": [attachment], "tasks": [plain]}), vec![]),
        (json!({"sealed": [attachment, attachment]}), vec![]),
        (json!({"sealed": [attachment]}), vec![readable_file]),
    ] {
        let zip =
            taskies_backup::export::export_snapshot(raw, &files, "test", NOON).expect("archive");
        let bytes = taskies_backup::seal(&zip, &public).expect("seal");
        setup
            .files
            .put(&BlobKey::new(user(), &source.id.to_string()), bytes.into())
            .await
            .expect("replace");
        setup
            .service
            .restore(user(), source.id, NOON + HOUR)
            .await
            .expect_err("invalid archive");
        assert_eq!(live(&setup).await, before);
        assert_eq!(setup.files.count(), 1);
        assert_eq!(setup.blobs.count(), 0);
        assert_eq!(
            setup.backups.list(user()).await.expect("backups"),
            vec![source.clone()]
        );
    }
}

#[tokio::test]
async fn reset_cleanup_retries_offline_backup_storage_and_keeps_current_snapshots() {
    let setup = setup();
    let snapshot = setup
        .service
        .run(user(), NOON)
        .await
        .expect("current backup");
    let other = Uuid::from_u128(2);
    for (owner, name, modified) in [
        (user(), "old", NOON - 1),
        (user(), "boundary", NOON),
        (user(), "new", NOON + 1),
        (other, "old", NOON - 1),
    ] {
        setup.files.set_now(modified);
        setup
            .files
            .put(&BlobKey::new(owner, name), Bytes::from_static(b"fixture"))
            .await
            .expect("file");
    }
    let offline = BackupService::new(
        Ports {
            records: setup.records.clone(),
            blobs: Arc::new(setup.blobs.clone()),
            files: Arc::new(InterruptedUpload(setup.files.clone(), Interrupt::Offline)),
            repository: Arc::new(setup.backups.clone()),
            vaults: setup.vault.clone(),
        },
        None,
        Limits::default(),
    );
    offline
        .clean_before(user(), NOON)
        .await
        .expect_err("retry deletion");
    assert_eq!(setup.files.count(), 5);
    for expected in [1, 0] {
        assert_eq!(
            setup
                .service
                .clean_before(user(), NOON)
                .await
                .expect("clean"),
            expected
        );
    }
    assert!(
        setup
            .files
            .get(&BlobKey::new(user(), "old"))
            .await
            .expect("get")
            .is_none()
    );
    assert_eq!(setup.files.count(), 4);
    setup
        .service
        .preview(user(), snapshot.id)
        .await
        .expect("still readable");
}

#[tokio::test]
async fn backup_sweep_refuses_a_large_unindexed_batch_before_deleting_any_file() {
    let setup = setup();
    let first = setup.service.run(user(), NOON).await.unwrap();
    let orphaned_user = Uuid::from_u128(2);
    let unknown = ["old-1", "old-2"].map(|id| BlobKey::new(orphaned_user, id));
    for key in &unknown {
        setup
            .files
            .put(key, Bytes::from_static(b"orphan"))
            .await
            .unwrap();
    }
    assert_eq!(
        setup
            .service
            .clean(NOON + HOUR, HOUR)
            .await
            .unwrap()
            .blocked
            .expect("over budget")
            .code(),
        "STORAGE_CLEANUP_LIMIT"
    );
    for key in &unknown {
        assert!(setup.files.get(key).await.unwrap().is_some());
    }

    let second = setup.service.run(user(), NOON + HOUR).await.unwrap();
    assert_eq!(
        setup
            .service
            .clean(NOON + HOUR, HOUR)
            .await
            .unwrap()
            .deleted,
        2
    );
    for key in &unknown {
        assert!(setup.files.get(key).await.unwrap().is_none());
    }
    for snapshot in [first, second] {
        assert!(setup.service.preview(user(), snapshot.id).await.is_ok());
    }
}
