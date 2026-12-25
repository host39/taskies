//! Per-account exclusion and cooldowns for the shared backup service.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use uuid::Uuid;

use crate::domains::backups::entities::{Snapshot, Trigger};
use crate::shared::errors::{DomainError, DomainResult};

/// Rule code for a busy account or a request within the cooldown (HTTP 429).
pub const RATE_LIMITED: &str = "BACKUP_RATE_LIMITED";

#[derive(Default)]
struct Account {
    busy: bool,
    // A retention change can remove an otherwise recent backup. Remember its id
    // only until the cooldown ends, never keeping the backup contents here.
    recent: HashMap<Uuid, (Trigger, i64)>,
}

#[derive(Default)]
pub(super) struct Jobs(Mutex<HashMap<Uuid, Account>>);

/// Only the map updates hold the mutex. Dropping a future releases its account.
pub(super) struct Job<'a> {
    jobs: &'a Jobs,
    user: Uuid,
}

impl Jobs {
    fn accounts(&self) -> MutexGuard<'_, HashMap<Uuid, Account>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn start(&self, user: Uuid, now: i64) -> DomainResult<Job<'_>> {
        let mut accounts = self.accounts();
        accounts.retain(|_, account| {
            account.recent.retain(|_, (_, until)| *until > now);
            account.busy || !account.recent.is_empty()
        });
        let account = accounts.entry(user).or_default();
        if account.busy {
            return Err(DomainError::business_rule(
                "A backup or restore is already running.",
                RATE_LIMITED,
            ));
        }
        account.busy = true;
        Ok(Job { jobs: self, user })
    }
}

impl Job<'_> {
    /// Include persisted history after a restart, deduplicating by snapshot id.
    pub(super) fn recent(
        &self,
        snapshots: &[Snapshot],
        trigger: Trigger,
        now: i64,
        interval: i64,
    ) -> Vec<Uuid> {
        let mut accounts = self.jobs.accounts();
        let account = accounts.entry(self.user).or_default();
        for snapshot in snapshots {
            let until = snapshot.created_at.saturating_add(interval);
            if snapshot.trigger == trigger && until > now {
                account.recent.insert(snapshot.id, (trigger, until));
            }
        }
        account
            .recent
            .iter()
            .filter_map(|(id, (kind, _))| (*kind == trigger).then_some(*id))
            .collect()
    }

    pub(super) fn finished(&self, snapshot: &Snapshot, interval: i64) {
        let mut accounts = self.jobs.accounts();
        accounts.entry(self.user).or_default().recent.insert(
            snapshot.id,
            (
                snapshot.trigger,
                snapshot.created_at.saturating_add(interval),
            ),
        );
    }
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        let mut accounts = self.jobs.accounts();
        if let Some(account) = accounts.get_mut(&self.user) {
            account.busy = false;
        }
    }
}
