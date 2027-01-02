use std::fs::{self, FileTimes};
use std::future::poll_fn;
use std::path::{Path, PathBuf};
use std::task::Poll;
use std::time::{Duration, SystemTime};

use bytes::Bytes;
use taskies_core::{BlobKey, BlobStore};
use taskies_storage::{LocalBlobs, verify_installation};
use uuid::Uuid;

fn staging(folder: &Path) -> Vec<PathBuf> {
    fs::read_dir(folder)
        .into_iter()
        .flatten()
        .map(|entry| entry.expect("entry").path())
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".upload-")
        })
        .collect()
}

#[tokio::test]
async fn cancelling_a_staged_upload_keeps_the_old_copy_and_allows_retry() {
    let root = std::env::temp_dir().join(format!("upload-{}", Uuid::new_v4()));
    let user = Uuid::new_v4();
    let folder = root.join(user.to_string());
    let key = BlobKey::new(user, "report");
    let target = folder.join(key.name());
    let blobs = LocalBlobs::new(&root);
    blobs
        .put(&key, Bytes::from_static(b"old"))
        .await
        .expect("original");
    // Drive the normal operation only up to staging. The filesystem worker creates
    // the file even though the caller no longer polls its future.
    let mut upload = blobs.put(&key, Bytes::from_static(b"new"));
    poll_fn(|cx| {
        assert!(upload.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while staging(&folder).is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("staged");
    drop(upload);
    tokio::time::timeout(Duration::from_secs(5), async {
        while !staging(&folder).is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("staging cleaned");
    assert_eq!(fs::read(&target).unwrap(), b"old");
    blobs
        .put(&key, Bytes::from_static(b"new"))
        .await
        .expect("retry");
    assert_eq!(fs::read(&target).unwrap(), b"new");
    assert!(staging(&folder).is_empty());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        for (path, expected) in [(&root, 0o700), (&folder, 0o700), (&target, 0o600)] {
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                expected
            );
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn reclaims_only_stale_unlocked_staging_files_of_the_requested_user() {
    let root = std::env::temp_dir().join(format!("cleanup-{}", Uuid::new_v4()));
    let user = Uuid::new_v4();
    let folder = root.join(user.to_string());
    let blobs = LocalBlobs::new(&root);
    let key = BlobKey::new(user, "report");
    blobs.put(&key, Bytes::from_static(b"kept")).await.unwrap();
    let stage = || folder.join(format!(".upload-{}", Uuid::new_v4().simple()));
    let (old, recent, active, unrelated) =
        (stage(), stage(), stage(), folder.join(".upload-notes"));
    let past = FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(7200));
    for path in [&old, &active, &unrelated] {
        fs::File::create(path).unwrap().set_times(past).unwrap();
    }
    fs::write(&recent, b"recent").unwrap();
    let held = fs::File::open(&active).unwrap();
    held.lock().unwrap();
    assert_eq!(blobs.clean_temporary(Uuid::new_v4()).await.unwrap(), 0);
    assert_eq!(blobs.clean_temporary(user).await.unwrap(), 1);
    assert!(!old.exists());
    assert!(active.exists() && recent.exists() && unrelated.exists());
    assert_eq!(blobs.list(user).await.unwrap().len(), 1);
    drop(held);
    assert_eq!(blobs.clean_temporary(user).await.unwrap(), 1);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn streamed_chunks_are_private_until_publication_and_cancel_cleanly() {
    let root = std::env::temp_dir().join(format!("chunks-{}", Uuid::new_v4()));
    let user = Uuid::new_v4();
    let folder = root.join(user.to_string());
    let key = BlobKey::new(user, "report");
    let target = folder.join(key.name());
    let blobs = LocalBlobs::new(&root);
    blobs.put(&key, Bytes::from_static(b"old")).await.unwrap();
    let mut first = blobs.stage(&key).await.unwrap().unwrap();
    first.write(b"new").await.unwrap();
    assert_eq!(staging(&folder).len(), 1);
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert_eq!(blobs.list(user).await.unwrap().len(), 1);
    drop(first);
    assert!(staging(&folder).is_empty());
    assert_eq!(fs::read(&target).unwrap(), b"old");

    let mut retry = blobs.stage(&key).await.unwrap().unwrap();
    retry.write(b"new ").await.unwrap();
    retry.write(b"file").await.unwrap();
    retry.publish().await.unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"new file");
    assert!(staging(&folder).is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn local_storage_binds_to_exactly_one_installation() {
    let root = std::env::temp_dir().join(format!("storage-owner-{}", Uuid::new_v4()));
    let blobs = LocalBlobs::new(&root);
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let (a, b) = tokio::join!(
        verify_installation(&blobs, first, "attachments"),
        verify_installation(&blobs, second, "attachments")
    );
    let (bound, rejected) = match (a, b) {
        (Ok(()), Err(_)) => (first, second),
        (Err(_), Ok(())) => (second, first),
        outcome => panic!("exactly one installation can claim the empty storage: {outcome:?}"),
    };
    verify_installation(&blobs, bound, "attachments")
        .await
        .unwrap();
    let file = BlobKey::new(Uuid::new_v4(), "existing");
    blobs.put(&file, Bytes::from_static(b"kept")).await.unwrap();
    for (installation, scope) in [(rejected, "attachments"), (bound, "backups")] {
        assert_eq!(
            verify_installation(&blobs, installation, scope)
                .await
                .unwrap_err()
                .code(),
            "STORAGE_INSTALLATION_MISMATCH"
        );
    }
    assert!(blobs.get(&file).await.unwrap().is_some());
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn local_storage_rejects_an_unmarked_directory_with_files() {
    let root = std::env::temp_dir().join(format!("storage-unbound-{}", Uuid::new_v4()));
    let blobs = LocalBlobs::new(&root);
    let file = BlobKey::new(Uuid::new_v4(), "existing");
    blobs.put(&file, Bytes::from_static(b"kept")).await.unwrap();
    assert_eq!(
        verify_installation(&blobs, Uuid::new_v4(), "attachments")
            .await
            .unwrap_err()
            .code(),
        "STORAGE_INSTALLATION_MISSING"
    );
    assert!(blobs.get(&file).await.unwrap().is_some());
    assert!(blobs.list(Uuid::nil()).await.unwrap().is_empty());
    fs::remove_dir_all(root).unwrap();
}
