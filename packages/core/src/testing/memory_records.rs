//! In-memory [`RecordRepository`] for tests: one global sequence, rows keyed by user, kind and id.
//! A transaction works on a copy and replaces the shared state on commit. Members of shared lists
//! are in `memory_shares`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use serde_json::Value;
use taskies_domain::model::{Link, LinkApp};
use uuid::Uuid;

use crate::domains::sharing::{Role, Share, group_of, list_of};
use crate::domains::sync::{
    Kind, RawData, Record, RecordRepository, RecordTransaction, Status, Write,
};
use crate::shared::errors::DomainResult;

type Key = (Uuid, Kind, String);

#[derive(Clone, Debug, Default)]
pub(super) struct State {
    pub(super) seq: i64,
    pub(super) rows: BTreeMap<Key, Record>,
    /// In the order they were invited.
    pub(super) members: Vec<MemberRow>,
    exits: BTreeMap<Key, i64>,
    paired_deletions: BTreeMap<(Uuid, String), DeletionProof>,
}

#[derive(Clone, Debug)]
struct DeletionProof {
    links: Vec<Link>,
    parent_id: Option<String>,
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

#[derive(Clone, Debug, Default)]
pub struct MemoryRecords {
    state: Arc<Mutex<State>>,
}

impl MemoryRecords {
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
            shared: Arc::clone(&self.state),
            state: self.lock().clone(),
            user,
        }))
    }

    async fn begin_shared(&self, user: Uuid) -> DomainResult<Box<dyn RecordTransaction>> {
        self.begin(user).await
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
        state
            .paired_deletions
            .retain(|(owner, _), _| *owner != user);
        Ok(u64::try_from(keys.len()).unwrap_or(u64::MAX))
    }

    async fn find(&self, user: Uuid, kind: Kind, id: &str) -> DomainResult<Option<Record>> {
        Ok(self.lock().rows.get(&(user, kind, id.to_owned())).cloned())
    }

    async fn paired_tombstone(
        &self,
        user: Uuid,
        id: &str,
        server: &str,
        remote_id: &str,
    ) -> DomainResult<Option<Record>> {
        let state = self.lock();
        let proved = state
            .paired_deletions
            .get(&(user, id.to_owned()))
            .is_some_and(|proof| {
                proof
                    .links
                    .iter()
                    .any(|link| link.server == server && link.id == remote_id)
                    && proof.parent_id.as_ref().is_none_or(|parent| {
                        state
                            .rows
                            .get(&(user, Kind::Tasks, parent.clone()))
                            .is_some_and(|record| record.data.is_some())
                    })
            });
        Ok(if proved {
            state.rows.get(&(user, Kind::Tasks, id.to_owned())).cloned()
        } else {
            None
        })
    }

    async fn snapshot(&self, user: Uuid) -> DomainResult<Vec<Record>> {
        Ok(self
            .lock()
            .rows
            .iter()
            .filter(|((owner, _, _), record)| *owner == user && record.data.is_some())
            .map(|(_, record)| record.clone())
            .collect())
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
}

struct MemoryTransaction {
    shared: Arc<Mutex<State>>,
    state: State,
    user: Uuid,
}

impl MemoryTransaction {
    fn deletion_proof(&self, user: Uuid, write: &Write, batch: &[Write]) -> Option<DeletionProof> {
        if write.kind != Kind::Tasks || write.data.is_some() {
            return None;
        }
        let existing = self.state.paired_deletions.get(&(user, write.id.clone()));
        if existing.is_some() {
            return existing.cloned();
        }
        if self.state.rows.iter().any(|((owner, kind, _), record)| {
            *owner == user
                && *kind == Kind::Tasks
                && record
                    .data
                    .as_ref()
                    .and_then(|task| task.get("parentId")?.as_str())
                    == Some(write.id.as_str())
        }) {
            return None;
        }
        let current = self
            .state
            .rows
            .get(&(user, Kind::Tasks, write.id.clone()))?;
        let data = current.data.as_ref()?;
        let parent_id = data
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if let Some(parent) = &parent_id
            && (!self
                .state
                .rows
                .get(&(user, Kind::Tasks, parent.clone()))
                .is_some_and(|row| row.data.is_some())
                || batch
                    .iter()
                    .any(|row| row.kind == Kind::Tasks && row.id == *parent && row.data.is_none()))
        {
            return None;
        }
        let mut links: Vec<Link> = serde_json::from_value(data.get("links")?.clone()).ok()?;
        if links.iter().any(|link| link.app == LinkApp::Habits) {
            return None;
        }
        links.retain(|link| link.app == LinkApp::Milestones);
        (!links.is_empty()).then_some(DeletionProof { links, parent_id })
    }
}

#[async_trait]
impl RecordTransaction for MemoryTransaction {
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

    async fn has_task_children(&mut self, task: &str) -> DomainResult<bool> {
        Ok(self.state.rows.iter().any(|((owner, kind, _), record)| {
            *owner == self.user
                && *kind == Kind::Tasks
                && record
                    .data
                    .as_ref()
                    .and_then(|data| data.get("parentId")?.as_str())
                    == Some(task)
        }))
    }

    async fn paired_time(&mut self, task: &str, limit: usize) -> DomainResult<(i64, Vec<Record>)> {
        let owned = self
            .state
            .rows
            .iter()
            .filter(|((owner, _, _), _)| *owner == self.user);
        let generation = owned
            .clone()
            .map(|(_, row)| row.seq)
            .max()
            .unwrap_or_default();
        let mut rows: Vec<_> = owned
            .filter(|((_, kind, _), row)| {
                *kind == Kind::TimeEntries
                    && row
                        .data
                        .as_ref()
                        .and_then(|data| data.get("taskId")?.as_str())
                        == Some(task)
            })
            .map(|(_, record)| record.clone())
            .collect();
        rows.sort_by(|first, second| first.id.cmp(&second.id));
        rows.truncate(limit);
        Ok((generation, rows))
    }

    async fn write(&mut self, writes: &[Write]) -> DomainResult<Vec<i64>> {
        self.write_in(self.user, writes).await
    }

    async fn write_in(&mut self, owner: Uuid, writes: &[Write]) -> DomainResult<Vec<i64>> {
        let proofs: Vec<_> = writes
            .iter()
            .map(|write| self.deletion_proof(owner, write, writes))
            .collect();
        let mut seqs = Vec::with_capacity(writes.len());
        for (write, proof) in writes.iter().zip(proofs) {
            if write.kind == Kind::Tasks {
                let key = (owner, write.id.clone());
                if let Some(links) = proof {
                    self.state.paired_deletions.insert(key, links);
                } else {
                    self.state.paired_deletions.remove(&key);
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
            .filter(|share| share.group.is_some() || !share.people.is_empty());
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

    async fn clear_paired_deletions(&mut self) -> DomainResult<()> {
        let user = self.user;
        self.state
            .paired_deletions
            .retain(|(owner, _), _| *owner != user);
        Ok(())
    }

    async fn end_sharing(&mut self, encrypted: bool) -> DomainResult<()> {
        let user = self.user;
        let kept: BTreeSet<(Uuid, String)> = self
            .state
            .members
            .iter()
            .filter(|member| !encrypted && self.state.group(member.owner, &member.list).is_some())
            .map(|member| (member.owner, member.list.clone()))
            .collect();
        self.state.leave(|member| {
            (member.owner == user || (member.joined && member.user == user))
                && !kept.contains(&(member.owner, member.list.clone()))
        });
        Ok(())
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
