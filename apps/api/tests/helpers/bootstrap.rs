use rustls::NamedGroup;
use rustls::crypto::CryptoProvider;
use sqlx::PgPool;
use taskies_core::BlobKey;
use taskies_core::testing::{MemoryBackups, MemoryBlobs, MemoryRecords};
use uuid::Uuid;

use super::*;
use crate::helpers::testing::{PUBLIC_URL, SETUP, config};

#[test]
fn installs_post_quantum_tls() {
    install_tls();
    let provider = CryptoProvider::get_default().expect("a process default");
    let groups: Vec<NamedGroup> = provider
        .kx_groups
        .iter()
        .map(|group| group.name())
        .collect();
    assert_eq!(groups.first(), Some(&NamedGroup::X25519MLKEM768));
    assert!(groups.contains(&NamedGroup::X25519), "classical fallback");
}

#[test]
fn email_links_name_the_public_server_without_changing_other_fields() {
    let mut vars = HashMap::from([
        (
            "AUTH_PUBLIC_URL".to_owned(),
            "https://sync.example".to_owned(),
        ),
        (
            "AUTH_EMAIL_LINK_URL".to_owned(),
            "https://app.example/auth/email?lang=fr&server=previous".to_owned(),
        ),
        (
            "AUTH_PASSWORD_RECOVERY_URL".to_owned(),
            "https://app.example/auth/recover".to_owned(),
        ),
    ]);
    identify_mail_server(&mut vars);
    assert_eq!(
        vars["AUTH_EMAIL_LINK_URL"],
        "https://app.example/auth/email?lang=fr&server=https%3A%2F%2Fsync.example"
    );
    assert_eq!(
        vars["AUTH_PASSWORD_RECOVERY_URL"],
        "https://app.example/auth/recover?server=https%3A%2F%2Fsync.example"
    );
}

#[tokio::test]
async fn periodic_storage_cleanup_does_not_run_on_startup() {
    let mut timer = cleanup_interval();
    assert!(
        tokio::time::timeout(Duration::from_millis(20), timer.tick())
            .await
            .is_err()
    );
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn reset_cleanup_reaches_the_next_page_at_the_same_timestamp(db: PgPool) {
    rsauth::migrate(&db).await.expect("auth schema");
    sqlx::migrate!("../../packages/database/migrations")
        .run(&db)
        .await
        .expect("Taskies schema");
    let rows = i64::from(STARTED_OVER_PAGE) + 1;
    sqlx::query(
        "INSERT INTO auth.users (id, username, display_name, role, created_at, updated_at)
         SELECT ('00000000-0000-0000-0000-' || lpad(to_hex(number), 12, '0'))::uuid,
                'reset-' || number, 'test-fixture'::bytea, 'user', now(), now()
         FROM generate_series(1, $1::bigint) AS number",
    )
    .bind(rows)
    .execute(&db)
    .await
    .expect("accounts");
    sqlx::query(
        "INSERT INTO auth.vault_retired_keys (user_id, kid, epoch, retired_at)
         SELECT id, 'retired', 1, now() + interval '1 minute' FROM auth.users",
    )
    .execute(&db)
    .await
    .expect("resets");
    let auth = RsAuth::builder()
        .pool(db.clone())
        .config(
            AuthConfig::builder()
                .public_url(PUBLIC_URL)
                .setup_token(SETUP)
                .opaque_setup(rsauth::opaque::generate_setup())
                .encryption(
                    rsauth::EncryptionConfig::new(rsauth::testing::Fakes::ENCRYPTION_KEY)
                        .expect("encryption config"),
                )
                .build()
                .expect("auth config"),
        )
        .build()
        .await
        .expect("auth");
    let config = config();
    let records = Arc::new(MemoryRecords::default());
    let blobs = Arc::new(MemoryBlobs::default());
    let files = Arc::new(MemoryBlobs::default());
    assert!(cleanup_matches(&db, blobs.as_ref(), "attachments").await);
    assert!(cleanup_matches(&db, files.as_ref(), "backups").await);
    let user = Uuid::from_u128(u128::from(STARTED_OVER_PAGE) + 1);
    let before = BlobKey::new(user, "before");
    let after = BlobKey::new(user, "after");
    let now = SystemClock.now();
    files.set_now(now);
    files.put(&before, "old backup".into()).await.expect("old");
    files.set_now(now + 120_000);
    files.put(&after, "new backup".into()).await.expect("new");
    let backups = Arc::new(backup_service(
        &config,
        Ports {
            records: records.clone(),
            blobs: blobs.clone(),
            files: files.clone(),
            repository: Arc::new(MemoryBackups::default()),
            vaults: Arc::new(AuthVaults::new(auth.clone())),
        },
    ));
    let context = ApiContext {
        cleanup: CleanupStores {
            attachments: blobs.clone(),
            backups: files.clone(),
        },
        attachments: Arc::new(AttachmentService::new(
            records,
            blobs,
            config.attachments.quota,
        )),
        config,
        app: Router::new(),
        db,
        auth,
        backups,
    };
    context.clean_hourly();
    tokio::time::timeout(Duration::from_secs(5), async {
        while files.get(&before).await.expect("old").is_some() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the last reset was processed");
    assert!(files.get(&after).await.expect("new").is_some());
}

#[sqlx::test(migrations = false)]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn cleanup_refuses_storage_bound_to_another_database(db: PgPool) {
    rsauth::migrate(&db).await.expect("auth schema");
    sqlx::migrate!("../../packages/database/migrations")
        .run(&db)
        .await
        .expect("Taskies schema");
    let files = MemoryBlobs::default();
    let original = storage_installation(&db).await.expect("installation ID");
    for purpose in ["attachments", "backups"] {
        let storage = MemoryBlobs::default();
        verify_installation(&storage, Uuid::new_v4(), purpose)
            .await
            .expect("different installation");
        let file = BlobKey::new(Uuid::new_v4(), "orphan");
        storage
            .put(&file, "keep".into())
            .await
            .expect("stored file");
        assert!(!cleanup_matches(&db, &storage, purpose).await);
        assert!(storage.get(&file).await.expect("preserved").is_some());
    }
    assert!(cleanup_matches(&db, &files, "attachments").await);
    verify_installation(&files, original, "attachments")
        .await
        .expect("matching installation");
}
