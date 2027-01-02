use std::sync::Arc;

use age::secrecy::ExposeSecret;
use bytes::Bytes;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::*;
use crate::domains::attachments::{AttachmentService, BlobKey, BlobStore, hex};
use crate::domains::backups::service::Ports;
use crate::domains::sync::{Change, Kind, RecordRepository, SyncService};
use crate::shared::errors::DomainError;
use crate::testing::e2ee::{FixedVault, envelope, file, kid};
use crate::testing::{MemoryBackups, MemoryBlobs, MemoryRecords};

/// 2026-12-07 (a Monday) 12:00 UTC.
const NOON: i64 = 1_796_644_800_000;
const HOUR: i64 = 60 * 60 * 1000;
const DAY: i64 = 24 * HOUR;

struct Setup {
    sync: SyncService,
    attachments: AttachmentService,
    records: Arc<MemoryRecords>,
    blobs: MemoryBlobs,
    files: MemoryBlobs,
    backups: MemoryBackups,
    vault: Arc<FixedVault>,
    service: BackupService,
    key: String,
}

fn secret() -> String {
    age::pq::Identity::generate()
        .to_string()
        .expose_secret()
        .to_owned()
}

fn setup_with(limits: Limits) -> Setup {
    let records = Arc::new(MemoryRecords::default());
    let blobs = MemoryBlobs::default();
    let files = MemoryBlobs::default();
    let backups = records.backups.clone();
    let vault = Arc::new(FixedVault::default());
    vault.set(Some(kid()));
    let key = secret();
    let service = BackupService::new(
        Ports {
            records: records.clone(),
            blobs: Arc::new(blobs.clone()),
            files: Arc::new(files.clone()),
            repository: Arc::new(backups.clone()),
            vaults: vault.clone(),
        },
        Some(key.clone()),
        limits,
    );
    Setup {
        sync: SyncService::new(records.clone()).vaults(vault.clone()),
        attachments: AttachmentService::new(records.clone(), Arc::new(blobs.clone()), 1 << 20),
        records,
        blobs,
        files,
        backups,
        vault,
        service,
        key,
    }
}

fn setup() -> Setup {
    setup_with(Limits::default())
}

fn user() -> Uuid {
    Uuid::from_u128(1)
}

/// A task as devices store it: every field the domain writes.
fn task(id: &str, title: &str) -> Value {
    json!({
        "id": id, "projectId": "inbox", "sectionId": null, "parentId": null, "title": title,
        "notes": "", "priority": 4, "labels": [], "due": null, "start": null,
        "recurrence": null, "order": 0.0, "completedAt": null, "createdAt": 1, "updatedAt": 2
    })
}

fn file_record(id: &str, bytes: &[u8]) -> Value {
    json!({
        "id": id, "taskId": "t1", "name": "note.txt", "mimeType": "text/plain",
        "size": bytes.len(), "sha256": hex(&Sha256::digest(bytes)),
        "createdAt": 1, "updatedAt": 1
    })
}

async fn push_task(setup: &Setup, id: &str, title: &str, updated_at: i64) {
    let sealed = envelope("tasks", id, &task(id, title));
    push(setup, "tasks", id, Some(sealed), updated_at).await;
}

async fn upload_file(setup: &Setup, id: &str) {
    let data = envelope("attachments", id, &file_record(id, b"hello"));
    push(setup, "attachments", id, Some(data), 1).await;
    let bytes = file(id, b"hello");
    setup
        .attachments
        .upload(user(), id, bytes.into(), None)
        .await
        .expect("sealed file");
}

async fn push(setup: &Setup, kind: &str, id: &str, data: Option<Value>, updated_at: i64) {
    let change = Change {
        source_list: None,
        kind: kind.to_owned(),
        id: id.to_owned(),
        data,
        updated_at,
        base: None,
    };
    setup
        .sync
        .write(user(), vec![change])
        .await
        .expect("record stored");
}

async fn live(setup: &Setup) -> Vec<(Kind, String, Value)> {
    setup
        .records
        .snapshot(user(), u64::MAX)
        .await
        .expect("snapshot")
        .expect("within the limit")
        .into_iter()
        .filter_map(|record| record.data.map(|data| (record.kind, record.id, data)))
        .collect()
}

fn settings(schedule: Schedule, zone: &str, keep: u16) -> Settings {
    Settings {
        schedule,
        minute: 3 * 60,
        weekday: 2,
        zone: zone.to_owned(),
        keep,
    }
}

#[test]
fn schedules_daily_and_weekly_slots_in_the_time_zone() {
    // 03:00 in Berlin (UTC+1 in December) is 02:00 UTC: the next one is tomorrow.
    let daily = settings(Schedule::Daily, "Europe/Berlin", 3);
    assert_eq!(daily.next(NOON), Some(NOON + DAY - 10 * HOUR));
    // Wednesday 03:00 UTC, two days after Monday.
    let weekly = settings(Schedule::Weekly, "UTC", 3);
    assert_eq!(weekly.next(NOON), Some(NOON + 2 * DAY - 9 * HOUR));
    // Exactly at the slot, the next slot is a week later.
    let slot = NOON + 2 * DAY - 9 * HOUR;
    assert_eq!(weekly.next(slot), Some(slot + 7 * DAY));
    assert_eq!(settings(Schedule::Off, "UTC", 3).next(NOON), None);
}

#[test]
fn checks_settings() {
    assert!(settings(Schedule::Daily, "UTC", 30).check(30).is_ok());
    assert!(settings(Schedule::Daily, "UTC", 31).check(30).is_err());
    assert!(settings(Schedule::Daily, "UTC", 0).check(30).is_err());
    assert!(
        settings(Schedule::Daily, "Mars/Olympus", 3)
            .check(30)
            .is_err()
    );
    let mut late = settings(Schedule::Daily, "UTC", 3);
    late.minute = 24 * 60;
    assert!(late.check(30).is_err());
    let mut weekday = settings(Schedule::Weekly, "UTC", 3);
    weekday.weekday = 7;
    assert!(weekday.check(30).is_err());
}

#[tokio::test]
async fn retention_keeps_exactly_n_and_never_the_newest() {
    let setup = setup_with(Limits {
        interval: 0,
        ..Limits::default()
    });
    push_task(&setup, "t1", "Milk", 1).await;
    setup
        .service
        .configure(user(), settings(Schedule::Off, "UTC", 2), NOON)
        .await
        .expect("configure");
    let mut taken = Vec::new();
    for step in 0..4 {
        taken.push(
            setup
                .service
                .run(user(), NOON + step)
                .await
                .expect("backup")
                .id,
        );
    }
    let kept: Vec<Uuid> = setup
        .service
        .overview(user())
        .await
        .expect("overview")
        .snapshots
        .iter()
        .map(|snapshot| snapshot.id)
        .collect();
    assert_eq!(kept, vec![taken[3], taken[2]]);
    assert_eq!(setup.files.count(), 2);

    // A storage limit below one backup still keeps the newest.
    let tiny = setup_with(Limits {
        storage: 1,
        interval: 0,
        ..Limits::default()
    });
    push_task(&tiny, "t1", "Milk", 1).await;
    let first = tiny.service.run(user(), NOON).await.expect("first");
    let second = tiny.service.run(user(), NOON + 1).await.expect("second");
    let kept = tiny
        .service
        .overview(user())
        .await
        .expect("overview")
        .snapshots;
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].id, second.id);
    assert_ne!(first.id, second.id);
}

#[tokio::test]
async fn back_up_now_is_rate_limited() {
    let setup = setup();
    setup.service.run(user(), NOON).await.expect("first");
    let error = setup
        .service
        .run(user(), NOON + 60_000)
        .await
        .expect_err("too soon");
    assert_eq!(error.code(), RATE_LIMITED);
    setup
        .service
        .run(user(), NOON + Limits::default().interval)
        .await
        .expect("later");
}

#[tokio::test]
async fn restores_records_deletions_and_files() {
    let setup = setup();
    push_task(&setup, "t1", "Milk", 1).await;
    push_task(&setup, "t2", "Bread", 1).await;
    upload_file(&setup, "a1").await;
    let before = live(&setup).await;
    let snapshot = setup.service.run(user(), NOON).await.expect("backup");
    assert_eq!(snapshot.counts.get("tasks"), Some(&2));
    assert_eq!(snapshot.counts.get("attachments"), Some(&1));
    let seen = setup.records.status(user()).await.expect("status").seq;

    // Change, delete, and add, and lose the file.
    push_task(&setup, "t1", "Oat milk", 5).await;
    push(&setup, "tasks", "t2", None, 5).await;
    push_task(&setup, "t3", "Eggs", 5).await;
    setup
        .blobs
        .delete(&BlobKey::new(user(), "a1"))
        .await
        .expect("delete file");

    let changed = live(&setup).await;
    let preview = setup
        .service
        .preview(user(), snapshot.id)
        .await
        .expect("preview");
    assert_eq!(preview.current.get("tasks"), Some(&2));
    assert!(!preview.key_changed);

    let restored = setup
        .service
        .restore(user(), snapshot.id, NOON + HOUR)
        .await
        .expect("restore");
    assert_eq!((restored.written, restored.deleted), (2, 1));
    assert_eq!(live(&setup).await, before);
    assert!(
        setup
            .blobs
            .get(&BlobKey::new(user(), "a1"))
            .await
            .expect("get")
            .is_some()
    );

    // A second device that synced before sees every restored change after its cursor.
    let synced = setup
        .sync
        .sync(user(), seen, Vec::new())
        .await
        .expect("sync");
    let mut pulled: Vec<String> = synced
        .pull
        .iter()
        .map(|record| format!("{}:{}:{}", record.kind, record.id, record.data.is_some()))
        .collect();
    pulled.sort();
    assert!(pulled.contains(&"tasks:t1:true".to_owned()), "{pulled:?}");
    assert!(pulled.contains(&"tasks:t2:true".to_owned()), "{pulled:?}");
    assert!(pulled.contains(&"tasks:t3:false".to_owned()), "{pulled:?}");

    // The state before the restore was backed up: restoring it undoes the restore.
    assert_eq!(restored.undo.trigger, Trigger::Restore);
    setup
        .service
        .restore(user(), restored.undo.id, NOON + 2 * HOUR)
        .await
        .expect("undo");
    assert_eq!(live(&setup).await, changed);
}

#[tokio::test]
async fn encrypted_accounts_back_up_ciphertext_only() {
    let setup = setup();
    let secret_task = task("t1", "Secret plan");
    push(
        &setup,
        "tasks",
        "t1",
        Some(envelope("tasks", "t1", &secret_task)),
        1,
    )
    .await;
    let before = live(&setup).await;
    let snapshot = setup.service.run(user(), NOON).await.expect("backup");
    assert_eq!(snapshot.kid, Some(kid()));
    assert_eq!(snapshot.counts.get("tasks"), Some(&1));

    // The stored file opens with the operator key and holds no plaintext.
    let blob = setup
        .files
        .get(&BlobKey::new(user(), &snapshot.id.to_string()))
        .await
        .expect("get")
        .expect("stored");
    let mut body = blob.body;
    let mut bytes = Vec::new();
    while let Some(chunk) = std::future::poll_fn(|context| body.as_mut().poll_next(context)).await {
        bytes.extend_from_slice(&chunk.expect("chunk"));
    }
    let zip = taskies_backup::unseal(&bytes, &setup.key).expect("unseal");
    let backup = taskies_backup::open(&zip, None).expect("open");
    assert!(backup.data.tasks.is_empty());
    assert_eq!(backup.data.other.get("sealed").map(Vec::len), Some(1));
    assert!(!String::from_utf8_lossy(&zip).contains("Secret plan"));

    push(&setup, "tasks", "t1", None, 5).await;
    setup.vault.set(Some("AQEBAQEBAQEBAQEBAQEBAQ".to_owned()));
    let preview = setup
        .service
        .preview(user(), snapshot.id)
        .await
        .expect("preview");
    assert!(preview.key_changed);
    setup
        .service
        .restore(user(), snapshot.id, NOON + HOUR)
        .await
        .expect("restore under a retired key");
    assert_eq!(live(&setup).await, before);
}

#[tokio::test]
async fn a_failed_restore_changes_nothing() {
    let setup = setup();
    push_task(&setup, "t1", "Milk", 1).await;
    let snapshot = setup.service.run(user(), NOON).await.expect("backup");
    push_task(&setup, "t1", "Oat milk", 5).await;
    let before = live(&setup).await;
    setup
        .files
        .put(
            &BlobKey::new(user(), &snapshot.id.to_string()),
            Bytes::from_static(b"damaged"),
        )
        .await
        .expect("damage");
    let error = setup
        .service
        .restore(user(), snapshot.id, NOON + HOUR)
        .await
        .expect_err("damaged");
    assert!(matches!(error, DomainError::Internal { .. }));
    assert_eq!(live(&setup).await, before);
    let missing = setup
        .service
        .restore(user(), Uuid::from_u128(9), NOON)
        .await;
    assert!(matches!(missing, Err(DomainError::EntityNotFound { .. })));
}

#[tokio::test]
async fn a_missed_schedule_runs_once() {
    let setup = setup();
    push_task(&setup, "t1", "Milk", 1).await;
    setup
        .service
        .configure(user(), settings(Schedule::Daily, "UTC", 10), NOON)
        .await
        .expect("configure");
    // The server was down for three days.
    setup.backups.set_next(user(), Some(NOON - 3 * DAY));
    let results = setup.service.tick(NOON).await.expect("tick");
    assert_eq!(results.len(), 1);
    assert!(setup.service.tick(NOON + 1).await.expect("tick").is_empty());
    let overview = setup.service.overview(user()).await.expect("overview");
    assert_eq!(overview.snapshots.len(), 1);
    assert_eq!(overview.snapshots[0].trigger, Trigger::Scheduled);
    assert_eq!(overview.state.next_at, Some(NOON + DAY - 9 * HOUR));
    assert_eq!(overview.state.failed_at, None);
}

#[tokio::test]
async fn cleans_files_no_backup_lists() {
    let setup = setup();
    let snapshot = setup.service.run(user(), NOON).await.expect("backup");
    let stray = BlobKey::new(user(), "stray");
    setup.files.set_now(NOON);
    setup
        .files
        .put(&stray, Bytes::from_static(b"x"))
        .await
        .expect("stray");
    assert_eq!(
        setup
            .service
            .clean(NOON + 1, HOUR)
            .await
            .expect("clean")
            .deleted,
        0
    );
    assert_eq!(
        setup
            .service
            .clean(NOON + 2 * HOUR, HOUR)
            .await
            .expect("clean")
            .deleted,
        1
    );
    assert!(
        setup
            .files
            .get(&BlobKey::new(user(), &snapshot.id.to_string()))
            .await
            .expect("get")
            .is_some()
    );
}

#[tokio::test]
async fn off_without_a_key() {
    let records = Arc::new(MemoryRecords::default());
    let service = BackupService::new(
        Ports {
            repository: Arc::new(records.backups.clone()),
            records,
            blobs: Arc::new(MemoryBlobs::default()),
            files: Arc::new(MemoryBlobs::default()),
            vaults: Arc::new(FixedVault::default()),
        },
        None,
        Limits::default(),
    );
    assert!(!service.enabled());
    let error = service.run(user(), NOON).await.expect_err("off");
    assert_eq!(error.code(), BACKUPS_OFF);
    assert!(service.tick(NOON).await.expect("tick").is_empty());
}

#[path = "../../../tests/backups/restore.rs"]
mod restore;
#[path = "../../../tests/backups/turns.rs"]
mod turns;
