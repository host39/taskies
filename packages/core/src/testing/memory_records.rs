//! In-memory [`RecordRepository`] for tests: one global sequence, rows keyed by user, kind and id.
//! A transaction works on a copy and replaces the shared state on commit. Members of shared lists
//! are in `memory_shares`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use serde_json::Value;
use taskies_crypto::JobVault;
use uuid::Uuid;

use crate::domains::backups::BackupRepository;
use crate::domains::sharing::{Role, Share, group_of, list_of};
use crate::domains::sync::repositories::{CheckedVault, SharedTransaction};
use crate::domains::sync::{
    Kind, RawData, Record, RecordRepository, RecordTransaction, Status, Write,
};
use crate::shared::errors::DomainResult;
use crate::testing::MemoryBackups;
use crate::testing::sharing::{GroupLookup, group_memberships};

type Key = (Uuid, Kind, String);

#[derive(Clone, Debug, Default)]
pub(super) struct State {
    pub(super) seq: i64,
    pub(super) rows: BTreeMap<Key, Record>,
    /// In the order they were invited.
    pub(super) members: Vec<MemberRow>,
    exits: BTreeMap<Key, i64>,
    paired_receipts: BTreeMap<(Uuid, String), Value>,
    paired_deletions: BTreeMap<(Uuid, String), Value>,
}

#[derive(Clone, Debug)]
pub(super) struct MemberRow {
    pub(super) id: Uuid,
    pub(super) owner: Uuid,
    pub(super) list: String,
    pub(super) user: Uuid,
    pub(super) role: Role,
    pub(super) invited_as: String,
    pub(super) joined: bool,
}

/// The list a stored record is in.
pub(super) fn listed(record: &Record) -> Option<&str> {
    list_of(record.kind, record.data.as_ref()?)
}

impl State {
    pub(super) fn next_seq(&mut self) -> i64 {
        self.seq += 1;
        self.seq
    }

    /// Stores a record, or removes it for `None`, and tells the members of a list it left.
    fn put(&mut self, key: Key, record: Option<Record>) {
        let into = record.as_ref().and_then(listed).map(str::to_owned);
        let from = self.rows.get(&key).and_then(listed).map(str::to_owned);
        match record {
            Some(record) => self.rows.insert(key.clone(), record),
            None => self.rows.remove(&key),
        };
        let Some(from) = from.filter(|from| Some(from) != into.as_ref()) else {
            return;
        };
        let (owner, kind, id) = key;
        for user in self.joined(owner, &from) {
            let seq = self.next_seq();
            self.exits.insert((user, kind, id.clone()), seq);
        }
        if kind == Kind::Projects {
            self.leave(|member| member.owner == owner && member.list == from);
        }
    }

    /// The group whose key encrypts a list.
    pub(super) fn group(&self, owner: Uuid, list: &str) -> Option<String> {
        let project = self.rows.get(&(owner, Kind::Projects, list.to_owned()))?;
        group_of(project.data.as_ref()?).map(str::to_owned)
    }

    fn joined(&self, owner: Uuid, list: &str) -> Vec<Uuid> {
        self.members
            .iter()
            .filter(|member| member.joined && member.owner == owner && member.list == list)
            .map(|member| member.user)
            .collect()
    }

    /// Takes these members out and returns how many there were. What is in the list leaves with
    /// them.
    pub(super) fn leave(&mut self, gone: impl Fn(&MemberRow) -> bool) -> usize {
        let (left, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.members)
            .into_iter()
            .partition(gone);
        self.members = kept;
        for member in left.iter().filter(|member| member.joined) {
            for (kind, id) in self.keys_in(member.owner, &member.list) {
                let seq = self.next_seq();
                self.exits.insert((member.user, kind, id), seq);
            }
        }
        left.len()
    }

    pub(super) fn keys_in(&self, owner: Uuid, list: &str) -> Vec<(Kind, String)> {
        self.rows
            .iter()
            .filter(|((user, _, _), record)| *user == owner && listed(record) == Some(list))
            .map(|((_, kind, id), _)| (*kind, id.clone()))
            .collect()
    }

    fn live(&self, user: Uuid, kind: Kind, id: &str) -> bool {
        self.rows
            .get(&(user, kind, id.to_owned()))
            .is_some_and(|record| record.data.is_some())
    }

    /// The records of the lists the user joined, with their owners. Of two with the same id, the
    /// one in the first list.
    fn reached(&self, user: Uuid) -> Vec<(Uuid, Record)> {
        let mut found = BTreeSet::new();
        self.members
            .iter()
            .filter(|member| member.joined && member.user == user)
            .flat_map(|member| {
                self.keys_in(member.owner, &member.list)
                    .into_iter()
                    .filter_map(|(kind, id)| self.rows.get(&(member.owner, kind, id)))
                    .map(|record| (member.owner, record.clone()))
            })
            .filter(|(_, record)| found.insert((record.kind, record.id.clone())))
            .collect()
    }
}

#[derive(Clone, Default)]
pub struct MemoryRecords {
    pub backups: MemoryBackups,
    state: Arc<Mutex<State>>,
    group_keys: Option<Arc<dyn GroupLookup>>,
}

impl fmt::Debug for MemoryRecords {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MemoryRecords")
            .finish_non_exhaustive()
    }
}

impl MemoryRecords {
    pub fn with_group_keys(mut self, vaults: Arc<dyn GroupLookup>) -> Self {
        self.group_keys = Some(vaults);
        self
    }

    /// Rows of every user, tombstones included.
    pub fn count(&self) -> usize {
        self.lock().rows.len()
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("records lock is never poisoned")
    }
}

#[async_trait]
impl RecordRepository for MemoryRecords {
    async fn begin(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>> {
        Ok(Box::new(MemoryTransaction {
            backups: self.backups.clone(),
            shared: Arc::clone(&self.state),
            state: self.lock().clone(),
            user,
        }))
    }

    async fn begin_shared(&self, user: Uuid, groups: &[String]) -> DomainResult<SharedTransaction> {
        let keys = match &self.group_keys {
            Some(vaults) => group_memberships(vaults.as_ref(), user, groups).await?,
            None => HashMap::new(),
        };
        Ok((self.begin(user).await?, keys))
    }

    async fn begin_vault_job(
        &self,
        user: Uuid,
        groups: &[String],
        shared: bool,
        job: &JobVault,
    ) -> DomainResult<Option<(SharedTransaction, CheckedVault)>> {
        if job.user().as_uuid() != user {
            return Ok(None);
        }
        let transaction = if shared {
            self.begin_shared(user, groups).await?
        } else {
            self.begin_job(user, groups).await?
        };
        let status = taskies_crypto::testing::status(job.key().kid().as_str());
        Ok(Some((
            transaction,
            CheckedVault {
                status,
                retired: Vec::new(),
            },
        )))
    }

    async fn begin_job(&self, user: Uuid, groups: &[String]) -> DomainResult<SharedTransaction> {
        self.begin_shared(user, groups).await
    }

    async fn status(&self, user: Uuid) -> DomainResult<Status> {
        let state = self.lock();
        let mut status = Status::default();
        for ((owner, kind, _), record) in &state.rows {
            if *owner != user {
                continue;
            }
            status.seq = status.seq.max(record.seq);
            if record.data.is_some() {
                *status.counts.entry(*kind).or_default() += 1;
            }
        }
        Ok(status)
    }

    async fn clear(&self, user: Uuid) -> DomainResult<u64> {
        let mut state = self.lock();
        let keys: Vec<Key> = state
            .rows
            .keys()
            .filter(|(owner, _, _)| *owner == user)
            .cloned()
            .collect();
        for key in &keys {
            state.put(key.clone(), None);
        }
        state.paired_receipts.retain(|(owner, _), _| *owner != user);
        state
            .paired_deletions
            .retain(|(owner, _), _| *owner != user);
        Ok(u64::try_from(keys.len()).unwrap_or(u64::MAX))
    }

    async fn find(&self, user: Uuid, kind: Kind, id: &str) -> DomainResult<Option<Record>> {
        Ok(self.lock().rows.get(&(user, kind, id.to_owned())).cloned())
    }

    async fn groups(&self, user: Uuid, keys: &[(Kind, String)]) -> DomainResult<Vec<String>> {
        let state = self.lock();
        let groups: BTreeSet<_> = keys
            .iter()
            .filter_map(|(kind, id)| state.rows.get(&(user, *kind, id.clone())))
            .filter_map(|record| group_of(record.data.as_ref()?).map(str::to_owned))
            .collect();
        Ok(groups.into_iter().collect())
    }

    async fn snapshot(&self, user: Uuid, limit: u64) -> DomainResult<Option<Vec<Record>>> {
        let records: Vec<_> = self
            .lock()
            .rows
            .iter()
            .filter(|((owner, _, _), record)| *owner == user && record.data.is_some())
            .map(|(_, record)| record.clone())
            .collect();
        let bytes: usize = records
            .iter()
            .filter_map(|record| {
                Some(record.data.as_ref()?.to_string().len() + record.id.len() + 128)
            })
            .sum();
        Ok((bytes as u64 <= limit).then_some(records))
    }

    async fn ids(&self, user: Uuid, kind: Kind) -> DomainResult<Vec<String>> {
        Ok(self
            .lock()
            .rows
            .iter()
            .filter(|((owner, row_kind, _), record)| {
                *owner == user && *row_kind == kind && record.data.is_some()
            })
            .map(|((_, _, id), _)| id.clone())
            .collect())
    }

    async fn attachment_cleanup_index(
        &self,
        user: Uuid,
    ) -> DomainResult<Vec<(String, Option<i64>)>> {
        Ok(self
            .lock()
            .rows
            .iter()
            .filter(|((owner, kind, _), _)| *owner == user && *kind == Kind::Attachments)
            .map(|((_, _, id), record)| {
                (
                    id.clone(),
                    record.data.is_none().then_some(record.updated_at),
                )
            })
            .collect())
    }
}

struct MemoryTransaction {
    backups: MemoryBackups,
    shared: Arc<Mutex<State>>,
    state: State,
    user: Uuid,
}

impl MemoryTransaction {
    async fn write_batch(
        &mut self,
        owner: Uuid,
        writes: &[Write],
        metadata: &BTreeMap<String, Value>,
    ) -> DomainResult<Vec<i64>> {
        let mut seqs = Vec::with_capacity(writes.len());
        for write in writes {
            if write.kind == Kind::Tasks {
                let key = (owner, write.id.clone());
                if write.data.is_some() {
                    self.state.paired_deletions.remove(&key);
                    if let Some(receipt) = metadata.get(&write.id) {
                        self.state.paired_receipts.insert(key, receipt.clone());
                    }
                } else {
                    self.state.paired_receipts.remove(&key);
                    if let Some(proof) = metadata.get(&write.id) {
                        self.state
                            .paired_deletions
                            .entry(key)
                            .or_insert_with(|| proof.clone());
                    }
                }
            }
            let seq = self.state.next_seq();
            let record = Record {
                kind: write.kind,
                id: write.id.clone(),
                data: write.data.clone(),
                seq,
                updated_at: write.updated_at,
            };
            self.state
                .put((owner, write.kind, write.id.clone()), Some(record));
            seqs.push(seq);
        }
        Ok(seqs)
    }
}

#[async_trait]
impl RecordTransaction for MemoryTransaction {
    async fn lock_backup(&mut self, id: Uuid) -> DomainResult<bool> {
        Ok(self
            .backups
            .list(self.user)
            .await?
            .iter()
            .any(|snapshot| snapshot.id == id))
    }

    async fn lock(&mut self, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>> {
        self.lock_in(self.user, keys).await
    }

    async fn lock_in(&mut self, owner: Uuid, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>> {
        Ok(keys
            .iter()
            .filter_map(|(kind, id)| self.state.rows.get(&(owner, *kind, id.clone())))
            .cloned()
            .collect())
    }

    async fn generation(&mut self) -> DomainResult<i64> {
        Ok(self
            .state
            .rows
            .iter()
            .filter(|((owner, _, _), _)| *owner == self.user)
            .map(|(_, row)| row.seq)
            .max()
            .unwrap_or_default())
    }

    async fn owned_page(
        &mut self,
        kind: Kind,
        list: Option<&str>,
        after: i64,
        limit: usize,
    ) -> DomainResult<Vec<Record>> {
        let mut rows: Vec<_> = self
            .state
            .rows
            .iter()
            .filter(|((owner, k, _), row)| {
                *owner == self.user
                    && *k == kind
                    && row.seq > after
                    && row.data.is_some()
                    && listed(row) == list
            })
            .map(|(_, row)| row.clone())
            .collect();
        rows.sort_by_key(|row| row.seq);
        rows.truncate(limit);
        Ok(rows)
    }

    async fn paired_proof(&mut self, id: &str) -> DomainResult<Option<Value>> {
        Ok(self
            .state
            .paired_deletions
            .get(&(self.user, id.to_owned()))
            .cloned())
    }

    async fn paired_receipts(&mut self, ids: &[String]) -> DomainResult<BTreeMap<String, Value>> {
        Ok(ids
            .iter()
            .filter_map(|id| {
                let value = self.state.paired_receipts.get(&(self.user, id.clone()))?;
                Some((id.clone(), value.clone()))
            })
            .collect())
    }

    async fn write_paired(
        &mut self,
        writes: &[Write],
        metadata: &BTreeMap<String, Value>,
    ) -> DomainResult<Vec<i64>> {
        self.write_batch(self.user, writes, metadata).await
    }

    async fn write(&mut self, writes: &[Write]) -> DomainResult<Vec<i64>> {
        self.write_in(self.user, writes).await
    }

    async fn write_in(&mut self, owner: Uuid, writes: &[Write]) -> DomainResult<Vec<i64>> {
        self.write_batch(owner, writes, &BTreeMap::new()).await
    }

    async fn pull(&mut self, after: i64, skip: &[i64], limit: usize) -> DomainResult<Vec<Record>> {
        let mut records: Vec<Record> = self
            .state
            .rows
            .iter()
            .filter(|((owner, _, _), record)| {
                *owner == self.user && record.seq > after && !skip.contains(&record.seq)
            })
            .map(|(_, record)| record.clone())
            .collect();
        records.sort_by_key(|record| record.seq);
        records.truncate(limit);
        Ok(records)
    }

    async fn shares(&mut self) -> DomainResult<Vec<Share>> {
        let user = self.user;
        let joined = self
            .state
            .members
            .iter()
            .filter(|member| {
                member.joined
                    && member.user == user
                    && !self.state.live(user, Kind::Projects, &member.list)
            })
            .map(|member| Share {
                owner: member.owner,
                list: member.list.clone(),
                role: member.role,
                group: self.state.group(member.owner, &member.list),
                people: Vec::new(),
            });
        let owned = self
            .state
            .rows
            .iter()
            .filter(|((owner, kind, _), record)| {
                *owner == user && *kind == Kind::Projects && listed(record).is_some()
            })
            .map(|((_, _, list), _)| Share {
                owner: user,
                list: list.clone(),
                role: Role::Owner,
                group: self.state.group(user, list),
                people: self
                    .state
                    .members
                    .iter()
                    .filter(|member| member.owner == user && member.list == *list)
                    .map(|member| member.user)
                    .collect(),
            })
            .filter(|share| !share.people.is_empty());
        let mut shares: Vec<Share> = joined.chain(owned).collect();
        shares.sort_by(|first, second| first.list.cmp(&second.list));
        Ok(shares)
    }

    async fn shared_records(
        &mut self,
        keys: &[(Kind, String)],
    ) -> DomainResult<Vec<(Uuid, Record)>> {
        let mut records = self.state.reached(self.user);
        records.retain(|(_, record)| keys.contains(&(record.kind, record.id.clone())));
        Ok(records)
    }

    async fn departed(&mut self, lists: &[String]) -> DomainResult<Vec<String>> {
        Ok(lists
            .iter()
            .filter(|list| {
                let key = (self.user, Kind::Projects, (*list).clone());
                self.state.exits.contains_key(&key)
                    && !self.state.live(self.user, Kind::Projects, list)
            })
            .cloned()
            .collect())
    }

    async fn pull_shared(
        &mut self,
        after: i64,
        skip: &[i64],
        limit: usize,
    ) -> DomainResult<Vec<(bool, Record<RawData>)>> {
        let user = self.user;
        let mut shared = self.state.reached(user);
        shared.retain(|(_, record)| !self.state.live(user, record.kind, &record.id));
        let reached: BTreeSet<(Kind, String)> = shared
            .iter()
            .map(|(_, record)| (record.kind, record.id.clone()))
            .collect();
        let own = self
            .state
            .rows
            .iter()
            .filter(|((owner, kind, id), record)| {
                *owner == user && (record.data.is_some() || !reached.contains(&(*kind, id.clone())))
            })
            .map(|(_, record)| (false, record.clone()));
        let gone = self
            .state
            .exits
            .iter()
            .filter(|((owner, kind, id), _)| {
                *owner == user
                    && !reached.contains(&(*kind, id.clone()))
                    && !self.state.live(user, *kind, id)
            })
            .map(|((_, kind, id), seq)| {
                let record = Record {
                    kind: *kind,
                    id: id.clone(),
                    data: None,
                    seq: *seq,
                    updated_at: 0,
                };
                (false, record)
            });
        let mut records: Vec<(bool, Record)> = own
            .chain(gone)
            .chain(shared.into_iter().map(|(_, record)| (true, record)))
            .filter(|(_, record)| record.seq > after && !skip.contains(&record.seq))
            .collect();
        records.sort_by_key(|(_, record)| record.seq);
        records
            .into_iter()
            .take(limit)
            .map(|(shared, record)| Ok((shared, record.encoded()?)))
            .collect()
    }

    async fn commit(self: Box<Self>) -> DomainResult<()> {
        *self.shared.lock().expect("records lock is never poisoned") = self.state;
        Ok(())
    }
}
