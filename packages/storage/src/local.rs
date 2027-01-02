//! Attachment files on local disk: `<root>/<user id>/<key name>`.
//!
//! Paths are built only from a user's UUID and a [`BlobKey`] name (64 hexadecimal characters),
//! never from anything a client sent, so no request can reach outside its user's folder.
//! Writes go to a temporary file in the same folder, are flushed to disk, and are then renamed
//! over the target, so a reader never sees half a file.

use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
use futures_util::stream;
use taskies_core::{Blob, BlobKey, BlobStore, DomainError, DomainResult, StagedBlob, Stored};
use tokio::fs::{self, File};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::task::spawn_blocking;
use uuid::Uuid;

/// Size of one chunk read while streaming a file.
const CHUNK: usize = 64 * 1024;
/// Prefix of temporary files; [`BlobKey::parse`] never accepts such names.
const TEMPORARY: &str = ".upload-";

#[derive(Clone, Debug)]
pub struct LocalBlobs {
    root: PathBuf,
}

impl LocalBlobs {
    /// Files go under `root`, which is created on the first write.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn folder(&self, user: Uuid) -> PathBuf {
        self.root.join(user.hyphenated().to_string())
    }

    fn path(&self, key: &BlobKey) -> PathBuf {
        self.folder(key.user).join(key.name())
    }

    async fn pending(&self, key: &BlobKey) -> DomainResult<Pending> {
        let folder = self.folder(key.user);
        let target = self.path(key);
        spawn_blocking(move || Pending::create(&folder, target))
            .await
            .map_err(|error| failed(error.into()))?
            .map_err(failed)
    }
}

fn missing(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
}

/// Own the name before the first suspension after creation. Dropping either the
/// opening task's result or the write future unlinks it, including on cancellation.
struct Pending {
    target: PathBuf,
    path: PathBuf,
    file: File,
    published: bool,
}

impl Pending {
    fn create(folder: &Path, target: PathBuf) -> io::Result<Self> {
        let mut directories = std::fs::DirBuilder::new();
        let mut options = std::fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

            directories.mode(0o700);
            options.mode(0o600);
        }
        directories.recursive(true).create(folder)?;
        let path = folder.join(format!("{TEMPORARY}{}", Uuid::new_v4().simple()));
        let file = options.write(true).create_new(true).open(&path)?;
        if let Err(error) = file.lock() {
            let _ = std::fs::remove_file(path);
            return Err(error);
        }
        Ok(Self {
            path,
            target,
            file: File::from_std(file),
            published: false,
        })
    }

    async fn flush(&mut self) -> DomainResult<()> {
        self.file.flush().await.map_err(failed)?;
        self.file.sync_all().await.map_err(failed)
    }
}

fn failed(error: io::Error) -> DomainError {
    DomainError::internal("storage.local.write.failed", error)
}

#[async_trait]
impl StagedBlob for Pending {
    async fn write(&mut self, bytes: &[u8]) -> DomainResult<()> {
        self.file.write_all(bytes).await.map_err(failed)
    }

    async fn publish(mut self: Box<Self>) -> DomainResult<()> {
        self.flush().await?;
        // No cancellation point between publication and releasing ownership.
        std::fs::rename(&self.path, &self.target).map_err(failed)?;
        self.published = true;
        Ok(())
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Old staging files can survive a process crash. Only the exact names this
/// adapter creates are candidates. An active writer keeps the file locked.
fn reclaim(entry: &std::fs::DirEntry) -> io::Result<bool> {
    let name = entry.file_name();
    let Some(suffix) = name.to_str().and_then(|name| name.strip_prefix(TEMPORARY)) else {
        return Ok(false);
    };
    if suffix.len() != 32 || !suffix.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(false);
    }
    let metadata = entry.metadata()?;
    if !metadata.is_file()
        || metadata.modified()?.elapsed().unwrap_or_default() < Duration::from_secs(3600)
    {
        return Ok(false);
    }
    let file = std::fs::File::open(entry.path())?;
    match file.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Ok(false),
        Err(std::fs::TryLockError::Error(error)) => return Err(error),
    }
    std::fs::remove_file(entry.path())?;
    Ok(true)
}

fn clean_temporary(folder: &Path) -> io::Result<u64> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if missing(&error) => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut deleted = 0;
    for entry in entries {
        match reclaim(&entry?) {
            Ok(removed) => deleted += u64::from(removed),
            // The writer or another cleanup finished in the meantime.
            Err(error) if missing(&error) => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(deleted)
}

fn modified(metadata: &std::fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|duration| i64::try_from(duration.as_millis()).ok())
        .unwrap_or(0)
}

#[async_trait]
impl BlobStore for LocalBlobs {
    async fn stage(&self, key: &BlobKey) -> DomainResult<Option<Box<dyn StagedBlob>>> {
        Ok(Some(Box::new(self.pending(key).await?)))
    }

    async fn put(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<()> {
        let mut pending = self
            .stage(key)
            .await?
            .expect("local disk stages every write");
        pending.write(&bytes).await?;
        pending.publish().await
    }

    async fn put_if_absent(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<bool> {
        let mut pending = self.pending(key).await?;
        pending.write(&bytes).await?;
        pending.flush().await?;
        match std::fs::hard_link(&pending.path, &pending.target) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(failed(error)),
        }
    }

    async fn get(&self, key: &BlobKey) -> DomainResult<Option<Blob>> {
        let file = match File::open(self.path(key)).await {
            Ok(file) => file,
            Err(error) if missing(&error) => return Ok(None),
            Err(error) => return Err(DomainError::internal("storage.local.open.failed", error)),
        };
        let size = file
            .metadata()
            .await
            .map_err(|error| DomainError::internal("storage.local.open.failed", error))?
            .len();
        let body = stream::unfold(Some(file), |file| async move {
            let mut file = file?;
            let mut buffer = BytesMut::zeroed(CHUNK);
            match file.read(&mut buffer).await {
                Ok(0) => None,
                Ok(read) => {
                    buffer.truncate(read);
                    Some((Ok(buffer.freeze()), Some(file)))
                }
                Err(error) => Some((Err(error), None)),
            }
        });
        Ok(Some(Blob {
            size,
            body: Box::pin(body),
        }))
    }

    async fn delete(&self, key: &BlobKey) -> DomainResult<bool> {
        match fs::remove_file(self.path(key)).await {
            Ok(()) => Ok(true),
            Err(error) if missing(&error) => Ok(false),
            Err(error) => Err(DomainError::internal("storage.local.delete.failed", error)),
        }
    }

    async fn list(&self, user: Uuid) -> DomainResult<Vec<Stored>> {
        let key = "storage.local.list.failed";
        let mut entries = match fs::read_dir(self.folder(user)).await {
            Ok(entries) => entries,
            Err(error) if missing(&error) => return Ok(Vec::new()),
            Err(error) => return Err(DomainError::internal(key, error)),
        };
        let mut stored = Vec::new();
        while let Some(entry) = entries
            .next_entry()
            .await
            .map_err(|error| DomainError::internal(key, error))?
        {
            let Some(blob) = entry
                .file_name()
                .to_str()
                .and_then(|name| BlobKey::parse(user, name))
            else {
                continue;
            };
            let metadata = match entry.metadata().await {
                Ok(metadata) if metadata.is_file() => metadata,
                Ok(_) => continue,
                // Deleted meanwhile.
                Err(error) if missing(&error) => continue,
                Err(error) => return Err(DomainError::internal(key, error)),
            };
            stored.push(Stored {
                key: blob,
                size: metadata.len(),
                modified: modified(&metadata),
            });
        }
        Ok(stored)
    }

    async fn clean_temporary(&self, user: Uuid) -> DomainResult<u64> {
        let folder = self.folder(user);
        spawn_blocking(move || clean_temporary(&folder))
            .await
            .map_err(|error| DomainError::internal("storage.local.cleanup.failed", error))?
            .map_err(|error| DomainError::internal("storage.local.cleanup.failed", error))
    }

    async fn users(&self) -> DomainResult<Vec<Uuid>> {
        let key = "storage.local.users.failed";
        let mut entries = match fs::read_dir(&self.root).await {
            Ok(entries) => entries,
            Err(error) if missing(&error) => return Ok(Vec::new()),
            Err(error) => return Err(DomainError::internal(key, error)),
        };
        let mut users = Vec::new();
        while let Some(entry) = entries
            .next_entry()
            .await
            .map_err(|error| DomainError::internal(key, error))?
        {
            if !entry
                .file_type()
                .await
                .map_err(|error| DomainError::internal(key, error))?
                .is_dir()
            {
                continue;
            }
            if let Some(user) = entry
                .file_name()
                .to_str()
                .and_then(|name| Uuid::parse_str(name).ok())
                .filter(|user| user.hyphenated().to_string() == entry.file_name().to_string_lossy())
            {
                users.push(user);
            }
        }
        Ok(users)
    }
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt;

    use super::*;

    fn root(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("taskies-storage-{name}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("temp dir");
        path
    }

    async fn read(blob: Blob) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut body = blob.body;
        while let Some(chunk) = body.next().await {
            bytes.extend_from_slice(&chunk.expect("chunk"));
        }
        bytes
    }

    #[tokio::test]
    async fn writes_reads_lists_and_deletes() {
        let root = root("round-trip");
        let blobs = LocalBlobs::new(&root);
        let user = Uuid::new_v4();
        let key = BlobKey::new(user, "a1");
        let large = vec![7_u8; CHUNK * 2 + 5];
        blobs
            .put(&key, Bytes::from(large.clone()))
            .await
            .expect("put");
        let blob = blobs.get(&key).await.expect("get").expect("found");
        assert_eq!(blob.size, large.len() as u64);
        assert_eq!(read(blob).await, large);

        blobs
            .put(&key, Bytes::from_static(b"new"))
            .await
            .expect("replace");
        let listed = blobs.list(user).await.expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].key, key);
        assert_eq!(listed[0].size, 3);
        assert!(listed[0].modified > 0);
        assert_eq!(blobs.users().await.expect("users"), vec![user]);

        assert!(blobs.delete(&key).await.expect("delete"));
        assert!(!blobs.delete(&key).await.expect("again"));
        assert!(blobs.get(&key).await.expect("get").is_none());
        std::fs::remove_dir_all(root).expect("cleanup");
    }

    #[tokio::test]
    async fn keeps_users_apart_and_ignores_stray_files() {
        let root = root("apart");
        let blobs = LocalBlobs::new(&root);
        let (alice, bob) = (Uuid::new_v4(), Uuid::new_v4());
        blobs
            .put(&BlobKey::new(alice, "a1"), Bytes::from_static(b"x"))
            .await
            .expect("put");
        assert!(
            blobs
                .get(&BlobKey::new(bob, "a1"))
                .await
                .expect("get")
                .is_none()
        );
        assert!(blobs.list(bob).await.expect("list").is_empty());
        let folder = root.join(alice.to_string());
        std::fs::write(folder.join(format!("{TEMPORARY}abc")), b"partial").expect("stray");
        std::fs::write(folder.join("notes.txt"), b"x").expect("stray");
        std::fs::create_dir_all(root.join("not-a-user")).expect("stray");
        assert_eq!(blobs.list(alice).await.expect("list").len(), 1);
        assert_eq!(blobs.users().await.expect("users"), vec![alice]);
        std::fs::remove_dir_all(root).expect("cleanup");
    }

    #[tokio::test]
    async fn a_missing_root_is_empty() {
        let blobs =
            LocalBlobs::new(std::env::temp_dir().join(format!("absent-{}", Uuid::new_v4())));
        assert!(blobs.users().await.expect("users").is_empty());
        assert!(blobs.list(Uuid::new_v4()).await.expect("list").is_empty());
    }
}
