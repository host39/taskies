//! Only a disposable database and a private, per-test backup tree are used here.
use std::fs;
use std::path::Path;
use std::sync::Arc;

use age::secrecy::ExposeSecret;
use serde_json::{Value, json};
use sqlx::PgPool;
use taskies_core::testing::MemoryBlobs;
use taskies_core::testing::e2ee::{FixedVault, envelope, kid};
use taskies_core::{BackupService, Change, Limits, Ports, SyncService};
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
async fn only_explicit_cleanup_after_conversion_removes_readable_copies(
    pool: PgPool,
) -> Result<()> {
    sqlx::raw_sql("CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY)")
        .execute(&pool)
        .await?;
    sqlx::migrate!("./migrations").run(&pool).await?;
    let owner = Uuid::new_v4();
    let other = Uuid::new_v4();
    sqlx::query("INSERT INTO auth.users VALUES ($1), ($2)")
        .bind(owner)
        .bind(other)
        .execute(&pool)
        .await?;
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
            records,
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
    sync.write(owner, vec![task(plain.clone(), 2)]).await?;
    service.run(owner, NOW).await?;
    service.run(other, NOW).await?;
    assert!(service.delete_readable(owner, NOW).await.is_err());
    vault.set(Some(kid()));
    assert!(service.delete_readable(owner, LATER).await.is_err());
    assert_eq!(
        service.run(owner, LATER).await.expect_err("mixed").code(),
        "BACKUP_ENCRYPTION_PENDING"
    );

    let sealed = envelope("tasks", "t1", &plain);
    sync.write(owner, vec![task(sealed.clone(), 3)]).await?;
    service.run(owner, LATER).await?;
    let before = archives(&root, owner, &key)?;
    assert_eq!(before.len(), 2);
    assert!(before.iter().any(|entry| entry.contains(WORD)));
    service.delete_readable(owner, LATER).await?;
    service.delete_readable(owner, LATER).await?;
    let live: Vec<String> =
        sqlx::query_scalar("SELECT row_to_json(r)::text FROM records r WHERE user_id = $1")
            .bind(owner)
            .fetch_all(&pool)
            .await?;
    assert_eq!(live.len(), 1);
    assert!(!live[0].contains(WORD));
    assert_eq!(serde_json::from_str::<Value>(&live[0])?["data"], sealed);
    let remaining = archives(&root, owner, &key)?;
    assert_eq!(remaining.len(), 1);
    assert!(!remaining[0].contains(WORD));
    assert!(remaining[0].contains("sealed"));
    assert_eq!(service.overview(owner).await?.snapshots.len(), 1);
    assert_eq!(archives(&root, other, &key)?.len(), 1);
    fs::remove_dir_all(root)?;
    Ok(())
}
