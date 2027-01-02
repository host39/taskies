//! Storage port for synced records. Every method is scoped to one user.

use std::collections::{BTreeMap, HashMap};

use async_trait::async_trait;
use serde_json::Value;
pub use taskies_crypto::RetiredKey;
use taskies_crypto::{JobVault, VaultStatus};
use uuid::Uuid;

use crate::domains::sharing::Share;
use crate::domains::sync::entities::{Kind, RawData, Record, Write};
use crate::shared::errors::DomainResult;

/// The highest `seq` of a user's records and how many live records (not deletions) each kind
/// holds.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    pub seq: i64,
    pub counts: BTreeMap<Kind, i64>,
}

/// A record transaction and the accepted group keys it holds stable until it finishes.
pub type SharedTransaction = (Box<dyn RecordTransaction>, HashMap<String, VaultStatus>);

#[derive(Debug)]
pub struct CheckedVault {
    pub status: VaultStatus,
    pub retired: Vec<RetiredKey>,
}

#[async_trait]
pub trait RecordRepository: Send + Sync {
    /// Starts the transaction of one sync request. Sync requests of the same user run one at a
    /// time, so `seq` grows in commit order for every user and no pull misses a record.
    async fn begin(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>>;

    async fn begin_restore(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>> {
        self.begin(user).await
    }

    /// Like [`RecordRepository::begin`], for a sync request that also reaches the lists others
    /// share with the user. It holds the locks of their owners as well, so `seq` grows in commit
    /// order over everything the user can see. The returned keys belong to the named groups the
    /// user can access and stay current until the transaction ends.
    async fn begin_shared(&self, user: Uuid, groups: &[String]) -> DomainResult<SharedTransaction>;

    /// Reads the same ordered view as `begin_shared`. Pulls can share locks with other pulls.
    async fn begin_pull(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>> {
        Ok(self.begin_shared(user, &[]).await?.0)
    }

    /// Hold the named groups before locking only this owner for a Milestones job.
    /// The job must confirm both the key ID and private status (epoch zero) before
    /// using a list key. Sharing can change the epoch while keeping the same key.
    async fn begin_job(&self, user: Uuid, groups: &[String]) -> DomainResult<SharedTransaction>;

    /// Locks the record transaction and rechecks the RSAuth job on its connection.
    async fn begin_vault_job(
        &self,
        user: Uuid,
        groups: &[String],
        shared: bool,
        job: &JobVault,
    ) -> DomainResult<Option<(SharedTransaction, CheckedVault)>>;

    /// Group keys named by the owner's stored records, before taking any locks.
    async fn groups(&self, user: Uuid, keys: &[(Kind, String)]) -> DomainResult<Vec<String>>;

    async fn status(&self, user: Uuid) -> DomainResult<Status>;

    /// Deletes every record of the user, tombstones included, and returns how many.
    async fn clear(&self, user: Uuid) -> DomainResult<u64>;

    /// One record of the user, tombstone or not, read without a lock.
    async fn find(&self, user: Uuid, kind: Kind, id: &str) -> DomainResult<Option<Record>>;

    /// Every live record of the user (no deletions), read as one consistent snapshot without
    /// waiting for sync requests (server backups). `None` when they pass `limit` bytes, where
    /// each record counts its JSON text, its id and 128 bytes.
    async fn snapshot(&self, user: Uuid, limit: u64) -> DomainResult<Option<Vec<Record>>>;

    /// The ids of the user's live records (not deletions) of one kind.
    async fn ids(&self, user: Uuid, kind: Kind) -> DomainResult<Vec<String>>;

    /// Attachment IDs and their server deletion times, if any.
    async fn attachment_cleanup_index(
        &self,
        user: Uuid,
    ) -> DomainResult<Vec<(String, Option<i64>)>>;
}

/// One sync request's transaction. Dropping it without [`RecordTransaction::commit`] rolls back.
#[async_trait]
pub trait RecordTransaction: Send {
    /// Hold a backup of this account until commit. A vault reset cascades to its
    /// backup index, so a restore cannot reinsert the previous vault's records.
    async fn lock_backup(&mut self, id: Uuid) -> DomainResult<bool>;

    /// The stored records among `keys`, locked until the transaction ends.
    async fn lock(&mut self, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>>;

    /// Last sequence of the owner's records, tombstones included.
    async fn generation(&mut self) -> DomainResult<i64>;

    /// Live owner records in a stored list, or under the account key when no list is named.
    async fn owned_page(
        &mut self,
        kind: Kind,
        list: Option<&str>,
        after: i64,
        limit: usize,
    ) -> DomainResult<Vec<Record>>;

    /// Read private retry metadata from a locked task tombstone, never from a sync pull.
    async fn paired_proof(&mut self, id: &str) -> DomainResult<Option<Value>>;

    /// Sealed authoritative occurrence receipts of the owner's locked tasks.
    async fn paired_receipts(&mut self, ids: &[String]) -> DomainResult<BTreeMap<String, Value>>;

    /// Atomically store the owner's writes and opaque task metadata. A live task
    /// carries a receipt and a tombstone carries a deletion proof, never both.
    async fn write_paired(
        &mut self,
        writes: &[Write],
        metadata: &BTreeMap<String, Value>,
    ) -> DomainResult<Vec<i64>>;

    /// Stores each write (a tombstone when `data` is `None`) with a new `seq` from the global
    /// sequence, and returns the new seqs in the order of `writes`.
    async fn write(&mut self, writes: &[Write]) -> DomainResult<Vec<i64>>;

    /// At most `limit` records with `seq > after`, oldest first, leaving out the seqs in `skip`.
    async fn pull(&mut self, after: i64, skip: &[i64], limit: usize) -> DomainResult<Vec<Record>>;

    /// Like [`RecordTransaction::lock`], in the account that owns a list shared with the user.
    async fn lock_in(&mut self, owner: Uuid, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>>;

    /// Like [`RecordTransaction::write`], in the account that owns a list shared with the user.
    async fn write_in(&mut self, owner: Uuid, writes: &[Write]) -> DomainResult<Vec<i64>>;

    /// The lists the user joined, and the user's own lists that others are in or invited to or
    /// that are encrypted for a group. A joined list with the id of a live list of the user's own is left out.
    async fn shares(&mut self) -> DomainResult<Vec<Share>>;

    /// The live records among `keys` in lists the user joined, with their owners, locked. When
    /// two owners have one with the same id, it is the one in the list joined first.
    async fn shared_records(
        &mut self,
        keys: &[(Kind, String)],
    ) -> DomainResult<Vec<(Uuid, Record)>>;

    /// Those of `lists` the user was in once and can no longer reach.
    async fn departed(&mut self, lists: &[String]) -> DomainResult<Vec<String>>;

    /// Like [`RecordTransaction::pull`], with the records of the lists the user joined (`true`
    /// next to each) and a deletion for every record that left them. The same shared record wins
    /// as in [`RecordTransaction::shared_records`]. Include the first row over the byte budget
    /// as lookahead, so a short page can still report more records.
    async fn pull_shared(
        &mut self,
        after: i64,
        skip: &[i64],
        limit: usize,
    ) -> DomainResult<Vec<(bool, Record<RawData>)>>;

    async fn commit(self: Box<Self>) -> DomainResult<()>;
}
