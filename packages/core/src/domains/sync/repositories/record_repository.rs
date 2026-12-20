//! Storage port for synced records. Every method is scoped to one user.

use std::collections::BTreeMap;

use async_trait::async_trait;
use uuid::Uuid;

use crate::domains::sync::entities::{Kind, Record, Write};
use crate::shared::errors::DomainResult;

/// The highest `seq` of a user's records and how many live records (not deletions) each kind
/// holds.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    pub seq: i64,
    pub counts: BTreeMap<Kind, i64>,
}

#[async_trait]
pub trait RecordRepository: Send + Sync {
    /// Starts the transaction of one sync request. Sync requests of the same user run one at a
    /// time, so `seq` grows in commit order for every user and no pull misses a record.
    async fn begin(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>>;

    async fn status(&self, user: Uuid) -> DomainResult<Status>;

    /// Deletes every record of the user, tombstones included, and returns how many.
    async fn clear(&self, user: Uuid) -> DomainResult<u64>;

    /// One record of the user, tombstone or not, read without a lock.
    async fn find(&self, user: Uuid, kind: Kind, id: &str) -> DomainResult<Option<Record>>;

    /// One authoritative leaf tombstone, available only for its former reciprocal link.
    async fn paired_tombstone(
        &self,
        user: Uuid,
        id: &str,
        server: &str,
        remote_id: &str,
    ) -> DomainResult<Option<Record>>;

    /// Every live record of the user (no deletions), read as one consistent snapshot without
    /// waiting for sync requests (server backups).
    async fn snapshot(&self, user: Uuid) -> DomainResult<Vec<Record>>;

    /// The ids of the user's live records (not deletions) of one kind.
    async fn ids(&self, user: Uuid, kind: Kind) -> DomainResult<Vec<String>>;
}

/// One sync request's transaction. Dropping it without [`RecordTransaction::commit`] rolls back.
#[async_trait]
pub trait RecordTransaction: Send {
    /// The stored records among `keys`, locked until the transaction ends.
    async fn lock(&mut self, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>>;

    async fn has_task_children(&mut self, task: &str) -> DomainResult<bool>;

    /// One task's live time entries on the same committed account generation.
    async fn paired_time(&mut self, task: &str, limit: usize) -> DomainResult<(i64, Vec<Record>)>;

    /// Stores each write (a tombstone when `data` is `None`) with a new `seq` from the global
    /// sequence, and returns the new seqs in the order of `writes`.
    async fn write(&mut self, writes: &[Write]) -> DomainResult<Vec<i64>>;

    /// At most `limit` records with `seq > after`, oldest first, leaving out the seqs in `skip`.
    async fn pull(&mut self, after: i64, skip: &[i64], limit: usize) -> DomainResult<Vec<Record>>;

    async fn commit(self: Box<Self>) -> DomainResult<()>;
}
