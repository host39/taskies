use std::future::{Future, poll_fn};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::task::Poll;

use taskies_backup::import::DATA_LIMIT;

use super::*;
use crate::DomainResult;
use crate::domains::attachments::{Blob, Stored};

const OTHER: Uuid = Uuid::from_u128(2);

/// Counts the files read, and holds the backup of [`user`] at its last step until it is open.
#[derive(Clone, Default)]
struct SlowFiles {
    files: MemoryBlobs,
    open: Arc<AtomicBool>,
    reads: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl BlobStore for SlowFiles {
    async fn put(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<()> {
        if key.user == user() {
            poll_fn(|_| match self.open.load(Ordering::Relaxed) {
                true => Poll::Ready(()),
                false => Poll::Pending,
            })
            .await;
        }
        self.files.put(key, bytes).await
    }

    async fn put_if_absent(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<bool> {
        self.files.put_if_absent(key, bytes).await
    }

    async fn get(&self, key: &BlobKey) -> DomainResult<Option<Blob>> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        self.files.get(key).await
    }

    async fn delete(&self, key: &BlobKey) -> DomainResult<bool> {
        self.files.delete(key).await
    }

    async fn list(&self, user: Uuid) -> DomainResult<Vec<Stored>> {
        self.files.list(user).await
    }

    async fn users(&self) -> DomainResult<Vec<Uuid>> {
        self.files.users().await
    }
}

fn slow_service(setup: &Setup) -> (BackupService, SlowFiles) {
    let slow = SlowFiles {
        files: setup.files.clone(),
        ..SlowFiles::default()
    };
    let service = BackupService::new(
        Ports {
            records: setup.records.clone(),
            blobs: Arc::new(slow.clone()),
            files: Arc::new(slow.clone()),
            repository: Arc::new(setup.backups.clone()),
            vaults: setup.vault.clone(),
        },
        Some(setup.key.clone()),
        Limits {
            interval: 0,
            ..Limits::default()
        },
    );
    (service, slow)
}

async fn waits<T>(job: &mut (impl Future<Output = T> + Unpin)) -> bool {
    poll_fn(|context| Poll::Ready(std::pin::Pin::new(&mut *job).poll(context).is_pending())).await
}

#[tokio::test]
async fn backups_and_restores_of_all_accounts_share_one_turn() {
    let setup = setup();
    let source = setup.service.run(OTHER, NOON - HOUR).await.expect("backup");
    setup
        .service
        .configure(OTHER, settings(Schedule::Daily, "UTC", 10), NOON - DAY)
        .await
        .expect("schedule");
    setup.backups.set_next(OTHER, Some(NOON));
    let (service, slow) = slow_service(&setup);
    let mut running = Box::pin(service.run(user(), NOON));
    assert!(waits(&mut running).await);

    let error = service.run(OTHER, NOON).await.expect_err("backup");
    assert_eq!(error.code(), RATE_LIMITED);
    let error = service
        .restore(OTHER, source.id, NOON)
        .await
        .expect_err("restore");
    assert_eq!(error.code(), RATE_LIMITED);
    assert!(service.tick(NOON).await.expect("tick").is_empty());
    let state = service.overview(OTHER).await.expect("overview").state;
    assert_eq!((state.next_at, state.failed_at), (Some(NOON), None));

    slow.open.store(true, Ordering::Relaxed);
    running.await.expect("backup");
    let results = service.tick(NOON + 60_000).await.expect("tick");
    assert!(matches!(results.as_slice(), [(OTHER, Ok(_))]));
    service
        .restore(OTHER, source.id, NOON + 60_000)
        .await
        .expect("restore");
}

#[tokio::test]
async fn a_cancelled_backup_gives_its_turn_back() {
    let setup = setup();
    let (service, _) = slow_service(&setup);
    let mut running = Box::pin(service.run(user(), NOON));
    assert!(waits(&mut running).await);
    service.run(OTHER, NOON).await.expect_err("turn taken");
    drop(running);
    service.run(OTHER, NOON).await.expect("backup");
}

#[tokio::test]
async fn one_account_cannot_keep_the_turn() {
    let setup = setup();
    let (service, slow) = slow_service(&setup);
    for minute in 0..3 {
        let now = NOON + minute * 60_000;
        slow.open.store(false, Ordering::Relaxed);
        let mut running = Box::pin(service.run(user(), now));
        assert!(waits(&mut running).await);
        service.run(OTHER, now).await.expect_err("turn taken");
        drop(running);
        slow.open.store(true, Ordering::Relaxed);

        let error = service.run(user(), now).await.expect_err("others wait");
        assert_eq!(error.code(), RATE_LIMITED);
        service.run(OTHER, now).await.expect("next in line");
    }
}

#[tokio::test]
async fn a_place_in_the_line_ends_when_nobody_asks_again() {
    let setup = setup();
    let (service, slow) = slow_service(&setup);
    let mut running = Box::pin(service.run(user(), NOON));
    assert!(waits(&mut running).await);
    service.run(OTHER, NOON).await.expect_err("turn taken");
    drop(running);
    slow.open.store(true, Ordering::Relaxed);

    let soon = service.run(user(), NOON + 119_999).await;
    assert_eq!(soon.expect_err("others wait").code(), RATE_LIMITED);
    service.run(user(), NOON + 120_000).await.expect("backup");
}

/// Gives [`user`] `count` records with the same data.
async fn fill(setup: &Setup, kind: Kind, data: &Value, count: usize) {
    let writes: Vec<_> = (0..count)
        .map(|index| crate::Write {
            kind,
            id: index.to_string(),
            data: Some(data.clone()),
            updated_at: 1,
        })
        .collect();
    let mut transaction = setup.records.begin(user()).await.expect("begin");
    transaction.write(&writes).await.expect("records");
    transaction.commit().await.expect("commit");
}

#[tokio::test]
async fn an_account_past_the_archive_limit_gets_no_backup_and_no_restore() {
    let setup = setup();
    let source = setup
        .service
        .run(user(), NOON - HOUR)
        .await
        .expect("backup");
    let data = envelope("tasks", "t", &task("t", &"word ".repeat(200_000)));
    fill(&setup, Kind::Tasks, &data, 64).await;

    let error = setup.service.run(user(), NOON).await.expect_err("backup");
    assert_eq!(error.code(), "BACKUP_TOO_LARGE");
    let error = setup
        .service
        .restore(user(), source.id, NOON)
        .await
        .expect_err("undo copy");
    assert_eq!(error.code(), "BACKUP_TOO_LARGE");
}

/// An archive needs more room for a record than the database counts.
#[tokio::test]
async fn an_account_just_below_the_limit_hears_when_its_archive_is_too_large() {
    let setup = setup();
    let data = envelope("tasks", "t", &task("t", &"word ".repeat(7_000)));
    let size = data.to_string().len() as u64 + 4 + 128;
    fill(&setup, Kind::Tasks, &data, (DATA_LIMIT / size) as usize).await;
    let counted = setup.records.snapshot(user(), DATA_LIMIT).await;
    assert!(counted.expect("snapshot").is_some());
    let error = setup.service.run(user(), NOON).await.expect_err("backup");
    assert_eq!(error.code(), "BACKUP_TOO_LARGE");
}

#[tokio::test]
async fn an_account_with_too_many_files_stops_before_reading_them() {
    let setup = setup();
    let data = envelope("attachments", "a", &file_record("a", b"hello"));
    fill(&setup, Kind::Attachments, &data, 10_001).await;
    let (service, slow) = slow_service(&setup);
    slow.open.store(true, Ordering::Relaxed);
    let error = service.run(user(), NOON).await.expect_err("too large");
    assert_eq!(error.code(), "BACKUP_TOO_LARGE");
    assert_eq!(slow.reads.load(Ordering::Relaxed), 0);
}
