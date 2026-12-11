//! In-memory [`BackupRepository`] for tests.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use uuid::Uuid;

use crate::domains::backups::{BackupRepository, Settings, Snapshot, State};
use crate::shared::errors::DomainResult;

#[derive(Debug, Default)]
struct Inner {
    states: HashMap<Uuid, State>,
    snapshots: HashMap<Uuid, Vec<Snapshot>>,
}

#[derive(Clone, Debug, Default)]
pub struct MemoryBackups {
    inner: Arc<Mutex<Inner>>,
}

impl MemoryBackups {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().expect("backups lock is never poisoned")
    }

    /// Moves a user's next scheduled run, as if time passed.
    pub fn set_next(&self, user: Uuid, next_at: Option<i64>) {
        if let Some(state) = self.lock().states.get_mut(&user) {
            state.next_at = next_at;
        }
    }
}

#[async_trait]
impl BackupRepository for MemoryBackups {
    async fn state(&self, user: Uuid) -> DomainResult<Option<State>> {
        Ok(self.lock().states.get(&user).cloned())
    }

    async fn save(
        &self,
        user: Uuid,
        settings: &Settings,
        next_at: Option<i64>,
    ) -> DomainResult<()> {
        let mut inner = self.lock();
        let state = inner.states.entry(user).or_insert_with(|| State {
            settings: settings.clone(),
            next_at,
            failed_at: None,
            error: None,
        });
        state.settings = settings.clone();
        state.next_at = next_at;
        Ok(())
    }

    async fn due(&self, now: i64, limit: usize) -> DomainResult<Vec<(Uuid, Settings)>> {
        let inner = self.lock();
        let mut due: Vec<(i64, Uuid, Settings)> = inner
            .states
            .iter()
            .filter_map(|(user, state)| {
                state
                    .next_at
                    .filter(|next| *next <= now)
                    .map(|next| (next, *user, state.settings.clone()))
            })
            .collect();
        due.sort_by_key(|(next, user, _)| (*next, *user));
        Ok(due
            .into_iter()
            .take(limit)
            .map(|(_, user, settings)| (user, settings))
            .collect())
    }

    async fn finish(
        &self,
        user: Uuid,
        next_at: Option<i64>,
        failure: Option<(i64, String)>,
    ) -> DomainResult<()> {
        if let Some(state) = self.lock().states.get_mut(&user) {
            state.next_at = next_at;
            state.failed_at = failure.as_ref().map(|(at, _)| *at);
            state.error = failure.map(|(_, error)| error);
        }
        Ok(())
    }

    async fn list(&self, user: Uuid) -> DomainResult<Vec<Snapshot>> {
        let mut list = self
            .lock()
            .snapshots
            .get(&user)
            .cloned()
            .unwrap_or_default();
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
        Ok(list)
    }

    async fn add(&self, user: Uuid, snapshot: &Snapshot) -> DomainResult<()> {
        self.lock()
            .snapshots
            .entry(user)
            .or_default()
            .push(snapshot.clone());
        Ok(())
    }

    async fn remove(&self, user: Uuid, id: Uuid) -> DomainResult<()> {
        if let Some(list) = self.lock().snapshots.get_mut(&user) {
            list.retain(|snapshot| snapshot.id != id);
        }
        Ok(())
    }
}
