//! Exclusion and cooldowns for the shared backup service.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, MutexGuard};

use uuid::Uuid;

use crate::domains::backups::entities::{Snapshot, Trigger};
use crate::shared::errors::{DomainError, DomainResult};

/// Rule code for a busy account or server, or a request within the cooldown (HTTP 429).
pub const RATE_LIMITED: &str = "BACKUP_RATE_LIMITED";

/// Milliseconds a refused account keeps its place. Scheduled backups ask again every minute.
const PLACE: i64 = 2 * 60 * 1000;

#[derive(Default)]
struct Account {
    busy: bool,
    // A retention change can remove an otherwise recent backup. Remember its id
    // only until the cooldown ends, never keeping the backup contents here.
    recent: HashMap<Uuid, (Trigger, i64)>,
}

/// One backup or restore is in memory at a time. Refused accounts come next, in order, so that
/// no account can keep the turn.
#[derive(Default)]
struct Line {
    taken: bool,
    waiting: VecDeque<(Uuid, i64)>,
}

#[derive(Default)]
pub(super) struct Jobs {
    accounts: Mutex<HashMap<Uuid, Account>>,
    line: Mutex<Line>,
}

/// Only the map updates hold the mutex. Dropping a future releases its account.
pub(super) struct Job<'a> {
    jobs: &'a Jobs,
    user: Uuid,
}

/// Hold it while the records and files of an account are in memory.
pub(super) struct Turn<'a>(&'a Jobs);

impl Jobs {
    fn accounts(&self) -> MutexGuard<'_, HashMap<Uuid, Account>> {
        self.accounts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn line(&self) -> MutexGuard<'_, Line> {
        self.line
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
    pub(super) fn turn(&self, now: i64) -> DomainResult<Turn<'_>> {
        let mut line = self.jobs.line();
        let until = now.saturating_add(PLACE);
        line.waiting.retain(|(_, until)| *until > now);
        match line.waiting.iter_mut().find(|(user, _)| *user == self.user) {
            Some(place) => place.1 = until,
            None => line.waiting.push_back((self.user, until)),
        }
        let first = line
            .waiting
            .front()
            .is_some_and(|(user, _)| *user == self.user);
        if line.taken || !first {
            return Err(DomainError::business_rule(
                "The server is busy with another backup or restore. Try again in a minute.",
                RATE_LIMITED,
            ));
        }
        line.waiting.pop_front();
        line.taken = true;
        Ok(Turn(self.jobs))
    }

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

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.line().taken = false;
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
