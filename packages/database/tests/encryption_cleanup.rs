//! Only a disposable database and a private, per-test backup tree are used here.
mod support;

use std::fs;
use std::path::Path;
use std::sync::Arc;

use age::secrecy::ExposeSecret;
use serde_json::{Value, json};
use sqlx::PgPool;
use taskies_core::testing::MemoryBlobs;
use taskies_core::testing::e2ee::{FixedVault, envelope, kid};
use taskies_core::{
    BackupService, Change, Kind, Limits, Ports, RecordRepository, SyncService, Write,
};
use taskies_database::{SqlxBackupRepository, SqlxRecordRepository};
use taskies_storage::LocalBlobs;
use uuid::Uuid;

const WORD: &str = "OrchidMeeting";
const NOW: i64 = 1_796_644_800_000;
const LATER: i64 = NOW + 86_400_000;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn task(data: Value, updated_at: i64) -> Change {
    Change {
        source_list: None,
        kind: "tasks".into(),
        id: "t1".into(),
        data: Some(data),
        updated_at,
        base: None,
    }
}

// Read what an operator could see after opening each archive, including compressed entries.
fn archives(root: &Path, user: Uuid, key: &str) -> Result<Vec<String>> {
    let mut contents = Vec::new();
    for file in fs::read_dir(root.join(user.to_string()))? {
        let zip = taskies_backup::unseal(&fs::read(file?.path())?, key)?;
        let (_, data) = taskies_backup::import::open_snapshot(&zip)?;
        contents.push(data.to_string());
    }
    Ok(contents)
}

#[sqlx::test(migrations = false)]
#[ignore = "requires a disposable PostgreSQL service with database creation privileges"]
async fn server_backups_refuse_readable_records_and_restore_only_envelopes(
    pool: PgPool,
) -> Result<()> {
    let [owner, other] = support::accounts(&pool).await;
    let root = std::env::temp_dir().join(format!("taskies-encryption-{}", Uuid::new_v4()));
    fs::create_dir(&root)?;
    let records = Arc::new(SqlxRecordRepository::new(pool.clone()));
    let vault = Arc::new(FixedVault::default());
    let sync = SyncService::new(records.clone()).vaults(vault.clone());
    let key = age::pq::Identity::generate()
        .to_string()
        .expose_secret()
        .to_owned();
    let service = BackupService::new(
        Ports {
            records: records.clone(),
            blobs: Arc::new(MemoryBlobs::default()),
            files: Arc::new(LocalBlobs::new(&root)),
            repository: Arc::new(SqlxBackupRepository::new(pool.clone())),
            vaults: vault.clone(),
        },
        Some(key.clone()),
        Limits::default(),
    );
    let plain = json!({
        "id": "t1", "projectId": "inbox", "sectionId": null, "parentId": null, "title": WORD,
        "notes": "", "priority": 4, "labels": [], "due": null, "start": null,
        "recurrence": null, "order": 0.0, "completedAt": null, "createdAt": 1, "updatedAt": 2
    });
    assert_eq!(
        service
            .run(owner, NOW)
            .await
            .expect_err("vault required")
            .code(),
        "BACKUP_ENCRYPTION_PENDING"
    );
    vault.set(Some(kid()));
    service.run(other, NOW).await?;
    let source = service.run(owner, NOW).await?;
    assert_eq!(source.kid, Some(kid()));
    assert!(
        sync.write(owner, vec![task(plain.clone(), 2)])
            .await
            .is_err()
    );
    // Simulate an invalid storage row below the normal sync boundary.
    let mut tx = records.begin(owner).await?;
    tx.write(&[Write {
        kind: Kind::Tasks,
        id: "t1".into(),
        data: Some(plain.clone()),
        updated_at: 2,
    }])
    .await?;
    tx.commit().await?;
    assert_eq!(
        service
            .run(owner, LATER)
            .await
            .expect_err("readable row")
            .code(),
        "BACKUP_ENCRYPTION_PENDING"
    );
    assert_eq!(
        service
            .restore(owner, source.id, LATER)
            .await
            .expect_err("readable undo")
            .code(),
        "BACKUP_ENCRYPTION_PENDING"
    );
    assert_eq!(
        service.overview(owner).await?.snapshots,
        vec![source.clone()]
    );
    assert_eq!(archives(&root, owner, &key)?.len(), 1);
    let sealed = envelope("tasks", "t1", &plain);
    sync.write(owner, vec![task(sealed.clone(), 3)]).await?;
    let saved = service.run(owner, LATER).await?;
    let mut foreign = records.begin(other).await?;
    assert!(!foreign.lock_backup(saved.id).await?);
    drop(foreign);
    records.clear(owner).await?;
    let restored = service.restore(owner, saved.id, LATER + 1).await?;
    assert_eq!(restored.undo.kid, Some(kid()));
    assert_eq!(restored.written, 1);
    let live: Vec<String> =
        sqlx::query_scalar("SELECT row_to_json(r)::text FROM records r WHERE user_id = $1")
            .bind(owner)
            .fetch_all(&pool)
            .await?;
    assert_eq!(live.len(), 1);
    assert!(!live[0].contains(WORD));
    assert_eq!(serde_json::from_str::<Value>(&live[0])?["data"], sealed);
    let remaining = archives(&root, owner, &key)?;
    assert_eq!(remaining.len(), 3);
    for contents in &remaining {
        assert!(!contents.contains(WORD));
        let data = serde_json::from_str::<Value>(contents)?;
        assert_eq!(data.as_object().expect("collections").len(), 1);
        assert!(data["sealed"].is_array());
    }
    assert!(
        remaining
            .iter()
            .any(|entry| entry.contains(sealed["sealed"].as_str().expect("ciphertext")))
    );
    assert_eq!(service.overview(owner).await?.snapshots.len(), 3);
    assert_eq!(archives(&root, other, &key)?.len(), 1);
    fs::remove_dir_all(root)?;
    Ok(())
}
