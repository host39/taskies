//! In-memory [`RecordRepository`] for tests: one global sequence, rows keyed by user, kind and id.
//! A transaction works on a copy and replaces the shared state on commit.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use uuid::Uuid;

use crate::domains::sync::{Kind, Record, RecordRepository, RecordTransaction, Status, Write};
use crate::shared::errors::DomainResult;

type Key = (Uuid, Kind, String);

#[derive(Clone, Debug, Default)]
struct State {
    seq: i64,
    rows: BTreeMap<Key, Record>,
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

    fn lock(&self) -> MutexGuard<'_, State> {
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
        let before = state.rows.len();
        state.rows.retain(|(owner, _, _), _| *owner != user);
        Ok(u64::try_from(before - state.rows.len()).unwrap_or(u64::MAX))
    }

    async fn find(&self, user: Uuid, kind: Kind, id: &str) -> DomainResult<Option<Record>> {
        Ok(self.lock().rows.get(&(user, kind, id.to_owned())).cloned())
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

#[async_trait]
impl RecordTransaction for MemoryTransaction {
    async fn lock(&mut self, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>> {
        Ok(keys
            .iter()
            .filter_map(|(kind, id)| self.state.rows.get(&(self.user, *kind, id.clone())))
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

    async fn write(&mut self, writes: &[Write]) -> DomainResult<Vec<i64>> {
        let mut seqs = Vec::with_capacity(writes.len());
        for write in writes {
            self.state.seq += 1;
            let record = Record {
                kind: write.kind,
                id: write.id.clone(),
                data: write.data.clone(),
                seq: self.state.seq,
                updated_at: write.updated_at,
            };
            self.state
                .rows
                .insert((self.user, write.kind, write.id.clone()), record);
            seqs.push(self.state.seq);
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

    async fn commit(self: Box<Self>) -> DomainResult<()> {
        *self.shared.lock().expect("records lock is never poisoned") = self.state;
        Ok(())
    }
}
