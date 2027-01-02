//! In-memory [`BlobStore`] for tests. `modified` comes from a settable clock, so cleanup tests
//! can age files.

use std::collections::BTreeMap;
use std::collections::btree_map::Entry;
use std::fmt;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use bytes::Bytes;
use uuid::Uuid;

use crate::domains::attachments::{Blob, BlobKey, BlobStore, Stored};
use crate::shared::errors::DomainResult;

/// Bytes and modified time, by user and key name.
type Files = BTreeMap<(Uuid, String), (Bytes, i64)>;

#[derive(Clone, Default)]
pub struct MemoryBlobs {
    files: Arc<Mutex<Files>>,
    now: Arc<AtomicI64>,
}

impl fmt::Debug for MemoryBlobs {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MemoryBlobs")
            .finish_non_exhaustive()
    }
}

impl MemoryBlobs {
    /// The time later writes record as `modified`.
    pub fn set_now(&self, now: i64) {
        self.now.store(now, Ordering::SeqCst);
    }

    /// Files of every user.
    pub fn count(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> MutexGuard<'_, Files> {
        self.files.lock().expect("blobs lock is never poisoned")
    }
}

#[async_trait]
impl BlobStore for MemoryBlobs {
    async fn put(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<()> {
        let now = self.now.load(Ordering::SeqCst);
        self.lock()
            .insert((key.user, key.name().to_owned()), (bytes, now));
        Ok(())
    }

    async fn put_if_absent(&self, key: &BlobKey, bytes: Bytes) -> DomainResult<bool> {
        let now = self.now.load(Ordering::SeqCst);
        match self.lock().entry((key.user, key.name().to_owned())) {
            Entry::Occupied(_) => Ok(false),
            Entry::Vacant(slot) => {
                slot.insert((bytes, now));
                Ok(true)
            }
        }
    }

    async fn get(&self, key: &BlobKey) -> DomainResult<Option<Blob>> {
        let file = self.lock().get(&(key.user, key.name().to_owned())).cloned();
        Ok(file.map(|(bytes, _)| Blob {
            size: bytes.len() as u64,
            body: Box::pin(Once(Some(bytes))),
        }))
    }

    async fn delete(&self, key: &BlobKey) -> DomainResult<bool> {
        Ok(self
            .lock()
            .remove(&(key.user, key.name().to_owned()))
            .is_some())
    }

    async fn list(&self, user: Uuid) -> DomainResult<Vec<Stored>> {
        Ok(self
            .lock()
            .iter()
            .filter(|((owner, _), _)| *owner == user)
            .filter_map(|((owner, name), (bytes, modified))| {
                Some(Stored {
                    key: BlobKey::parse(*owner, name)?,
                    size: bytes.len() as u64,
                    modified: *modified,
                })
            })
            .collect())
    }

    async fn users(&self) -> DomainResult<Vec<Uuid>> {
        let mut users: Vec<Uuid> = self.lock().keys().map(|(user, _)| *user).collect();
        users.dedup();
        Ok(users)
    }
}

/// A stream of one chunk.
struct Once(Option<Bytes>);

impl futures_core::Stream for Once {
    type Item = std::io::Result<Bytes>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        std::task::Poll::Ready(self.0.take().map(Ok))
    }
}
