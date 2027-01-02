//! The blob storage port: where attachment files live on the server (local disk or an
//! S3-compatible bucket; `docs/env.md`, "Attachments").

use std::fmt;
use std::io;
use std::pin::Pin;

use async_trait::async_trait;
use bytes::Bytes;
use futures_core::Stream;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::shared::errors::DomainResult;

/// The bytes of a stored file, read in chunks.
pub type BlobStream = Pin<Box<dyn Stream<Item = io::Result<Bytes>> + Send>>;

/// Where one attachment's file is stored: the owner and a name derived from the attachment id.
///
/// Record ids are chosen by devices and may hold any character, so they never reach a storage
/// path: `name` is the SHA-256 of the id in lowercase hexadecimal (64 characters of `0-9a-f`),
/// which no input can turn into `..`, a separator, or another user's folder.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct BlobKey {
    pub user: Uuid,
    name: String,
}

impl BlobKey {
    pub fn new(user: Uuid, id: &str) -> Self {
        Self {
            user,
            name: hex(&Sha256::digest(id.as_bytes())),
        }
    }

    /// A key read back from storage: `None` unless `name` has the form [`BlobKey::new`] makes,
    /// so stray files (temporary uploads, anything an operator put there) are never touched.
    pub fn parse(user: Uuid, name: &str) -> Option<Self> {
        let valid = name.len() == 64
            && name
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
        valid.then(|| Self {
            user,
            name: name.to_owned(),
        })
    }

    /// The storage name: 64 lowercase hexadecimal characters.
    pub fn name(&self) -> &str {
        &self.name
    }
}

impl fmt::Display for BlobKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}/{}", self.user, self.name)
    }
}

/// Lowercase hexadecimal.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A stored file opened for reading.
pub struct Blob {
    pub size: u64,
    pub body: BlobStream,
}

impl fmt::Debug for Blob {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Blob")
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

/// A stored file as a listing shows it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stored {
    pub key: BlobKey,
    pub size: u64,
    /// When it was written, in milliseconds since the epoch.
    pub modified: i64,
}

/// An unpublished file. Dropping it discards any bytes received.
#[async_trait]
pub trait StagedBlob: Send {
    async fn write(&mut self, bytes: &[u8]) -> DomainResult<()>;
    async fn publish(self: Box<Self>) -> DomainResult<()>;
}

/// File storage for attachments. Every key carries its user, so an adapter keeps each user's
/// files apart; writes are atomic (a reader sees the old file or the whole new one).
#[async_trait]
pub trait BlobStore: Send + Sync {
    /// Disk adapters can stage while receiving. Single-PUT adapters use a bounded buffer.
    async fn stage(&self, _key: &BlobKey) -> DomainResult<Option<Box<dyn StagedBlob>>> {
        Ok(None)
    }

    /// Stores the file, replacing any file under the same key.
    async fn put(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<()>;

    /// Atomically stores a new file without replacing an existing one.
    async fn put_if_absent(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<bool>;

    /// Opens the file for reading, or `None` when there is none.
    async fn get(&self, key: &BlobKey) -> DomainResult<Option<Blob>>;

    /// Deletes the file; `false` when there was none.
    async fn delete(&self, key: &BlobKey) -> DomainResult<bool>;

    /// Every file of the user.
    async fn list(&self, user: Uuid) -> DomainResult<Vec<Stored>>;

    /// Reclaims abandoned staging files. Object stores publish complete objects directly.
    async fn clean_temporary(&self, _user: Uuid) -> DomainResult<u64> {
        Ok(0)
    }

    /// Every user with at least one stored file (for the cleanup job).
    async fn users(&self) -> DomainResult<Vec<Uuid>>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_never_carry_the_id() {
        let user = Uuid::nil();
        let key = BlobKey::new(user, "../../other-user/secret");
        assert_eq!(key.name().len(), 64);
        assert!(key.name().bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(BlobKey::parse(user, key.name()), Some(key.clone()));
        assert_eq!(key, BlobKey::new(user, "../../other-user/secret"));
        assert_ne!(key, BlobKey::new(user, "other"));
    }

    #[test]
    fn parses_only_names_it_makes() {
        let user = Uuid::nil();
        assert!(BlobKey::parse(user, "..").is_none());
        assert!(BlobKey::parse(user, &"A".repeat(64)).is_none());
        assert!(BlobKey::parse(user, &format!("{}.tmp", "a".repeat(64))).is_none());
    }
}
