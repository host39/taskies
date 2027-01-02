//! The sync use cases of the Taskies API (`docs/sync.md`): push and pull in one transaction,
//! status, and reset.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Arc;

use serde_json::Value;
use taskies_crypto::{Refusal, VaultStatus, admit};
use taskies_domain::sync::INBOX_ID;
use uuid::Uuid;

use crate::domains::sharing::{Share, group_of};
use crate::domains::sync::entities::{
    Change, Kind, MAX_PUSH, PULL_BYTES, PULL_LIMIT, RawData, Record, Verdict, Write, judge, key_id,
};
use crate::domains::sync::repositories::{
    OpenAccount, RecordRepository, SharedTransaction, Status, Vaults,
};
use crate::domains::sync::services::occurrences::preserve_receipt;
use crate::domains::sync::services::shared_lists::{
    Route, RoutedWrites, SharedLists, apply_routes, seen,
};
use crate::shared::errors::{DomainError, DomainResult};

/// A pushed record with an optional absence precondition.
#[derive(Debug)]
pub struct SyncChange {
    pub change: Change,
    pub create_if_missing: bool,
}

impl From<Change> for SyncChange {
    fn from(change: Change) -> Self {
        Self {
            change,
            create_if_missing: false,
        }
    }
}

/// Why a pushed change was not stored.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Reason {
    /// Someone else wrote the record since the device saw it, and the stored copy wins.
    Conflict,
    /// The change breaks a rule (kind, id, size, or shape).
    Invalid,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Conflict => "conflict",
            Self::Invalid => "invalid",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Accepted {
    pub kind: Kind,
    pub id: String,
    pub seq: i64,
    /// The change won over a deletion its device had not seen: what was deleted with the record
    /// is the device's to restore (`docs/sync.md`, "Edits That Win Over a Deletion").
    pub revived: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Rejected {
    /// The kind as pushed (it may be unknown).
    pub kind: String,
    pub id: String,
    pub reason: Reason,
    /// What was wrong, for [`Reason::Invalid`] and for a change the caller's role does not allow.
    pub message: Option<String>,
    /// Set when the record's encryption does not match the account's key vault
    /// ([`taskies_crypto::Refusal::code`]): the device reads the vault again and sends the change as it requires.
    pub code: Option<&'static str>,
    /// The server's copy, for [`Reason::Conflict`].
    pub current: Option<Record>,
}

/// The answer to one sync request.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Synced<T = Value> {
    pub cursor: i64,
    pub accepted: Vec<Accepted>,
    pub rejected: Vec<Rejected>,
    pub pull: Vec<Record<T>>,
    pub more: bool,
    /// The shared lists the account can reach now; `None` for a paired edit, which does not look.
    pub shares: Option<Vec<Share>>,
}

impl<T> Synced<T> {
    pub fn map_pull<U>(
        self,
        convert: impl Fn(Record<T>) -> DomainResult<Record<U>>,
    ) -> DomainResult<Synced<U>> {
        let pull = self
            .pull
            .into_iter()
            .map(convert)
            .collect::<DomainResult<_>>()?;
        Ok(Synced {
            pull,
            cursor: self.cursor,
            accepted: self.accepted,
            rejected: self.rejected,
            more: self.more,
            shares: self.shares,
        })
    }
}

pub struct SyncService {
    pub(super) records: Arc<dyn RecordRepository>,
    pub(super) vaults: Option<Arc<dyn Vaults>>,
}

impl fmt::Debug for SyncService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SyncService")
            .field("has_vaults", &self.vaults.is_some())
            .finish_non_exhaustive()
    }
}

impl SyncService {
    pub fn new(records: Arc<dyn RecordRepository>) -> Self {
        Self {
            records,
            vaults: None,
        }
    }

    /// Reads the account's key vault: content must be encrypted with its key.
    pub fn vaults(mut self, vaults: Arc<dyn Vaults>) -> Self {
        self.vaults = Some(vaults);
        self
    }

    /// The current key of the user's vault, `None` without one (or without a vault port).
    pub async fn vault(&self, user: Uuid) -> DomainResult<Option<VaultStatus>> {
        match &self.vaults {
            Some(vaults) => vaults.status(user).await,
            None => Ok(None),
        }
    }

    /// Applies `push` and pulls the records after `cursor`, in one transaction.
    ///
    /// `cursor` in the answer covers the accepted changes only when `more` is `false`: while
    /// more records wait, it stops at the last pulled one, and the accepted changes come back in
    /// a later pull (their seqs are higher than every waiting record).
    pub async fn sync(&self, user: Uuid, cursor: i64, push: Vec<Change>) -> DomainResult<Synced> {
        self.exchange(
            user,
            cursor,
            push.into_iter().map(SyncChange::from).collect(),
        )
        .await?
        .map_pull(Record::decoded)
    }

    /// Atomically retire one locally verified project copy. Only the caller's own live rows
    /// can be retired. A concurrent write (including a new child) cancels the entire operation.
    pub async fn retire_project(
        &self,
        user: Uuid,
        cursor: i64,
        push: Vec<Change>,
    ) -> DomainResult<Synced> {
        if cursor <= 0 || push.is_empty() || push.len() > MAX_PUSH {
            return Err(DomainError::validation(
                "Send one complete project and its latest cursor.",
            ));
        }
        let (valid, rejected) = sort(push.into_iter().map(SyncChange::from).collect());
        if !rejected.is_empty()
            || !valid.iter().any(|(kind, _, _)| *kind == Kind::Projects)
            || valid.iter().any(|(kind, change, _)| {
                change.source_list.is_some()
                    || change.data.is_some()
                    || change.base.is_none()
                    || !matches!(
                        kind,
                        Kind::Projects
                            | Kind::Sections
                            | Kind::Tasks
                            | Kind::TimeEntries
                            | Kind::Attachments
                    )
            })
        {
            return Err(DomainError::validation(
                "Send only project deletions with exact revisions.",
            ));
        }
        let (mut transaction, _) = self.records.begin_shared(user, &[]).await?;
        let shares = transaction.shares().await?;
        let keys: Vec<_> = valid
            .iter()
            .map(|(kind, change, _)| (*kind, change.id.clone()))
            .collect();
        let current = transaction.lock(&keys).await?;
        let bases: HashMap<_, _> = current
            .iter()
            .filter(|row| row.data.is_some())
            .map(|row| ((row.kind, row.id.as_str()), row.seq))
            .collect();
        if !transaction.pull(cursor, &[], 1).await?.is_empty()
            || valid.iter().any(|(kind, change, _)| {
                bases.get(&(*kind, change.id.as_str())).copied() != change.base
                    || (*kind == Kind::Projects
                        && shares.iter().any(|share| share.list == change.id))
            })
        {
            return Ok(Synced::default());
        }
        let writes: Vec<_> = valid
            .into_iter()
            .map(|(kind, change, _)| Write {
                kind,
                id: change.id,
                data: None,
                updated_at: change.updated_at,
            })
            .collect();
        let seqs = transaction.write(&writes).await?;
        transaction.commit().await?;
        Ok(Synced {
            cursor: seqs.iter().copied().max().unwrap_or(cursor),
            accepted: writes
                .into_iter()
                .zip(seqs)
                .map(|(write, seq)| Accepted {
                    kind: write.kind,
                    id: write.id,
                    seq,
                    revived: false,
                })
                .collect(),
            ..Synced::default()
        })
    }

    /// Sync with the caller's own data left as stored JSON for the HTTP response.
    pub async fn exchange(
        &self,
        user: Uuid,
        cursor: i64,
        push: Vec<SyncChange>,
    ) -> DomainResult<Synced<RawData>> {
        if push.len() > MAX_PUSH {
            return Err(DomainError::business_rule(
                format!("A sync can push at most {MAX_PUSH} changes."),
                "TOO_MANY_CHANGES",
            )
            .with_context("limit", MAX_PUSH));
        }
        if cursor < 0 {
            return Err(
                DomainError::validation("The cursor cannot be negative.").with_field("cursor")
            );
        }

        let (valid, rejected) = sort(push);
        let vault = self.vault(user).await?;
        if valid.is_empty() {
            let mut transaction = self.records.begin_pull(user).await?;
            let shares = transaction.shares().await?;
            let rows = transaction.pull_shared(cursor, &[], PULL_LIMIT + 1).await?;
            drop(transaction);
            let (pull, more) = pull_page(rows)?;
            let cursor = pull.last().map_or(cursor, |record| record.seq);
            return Ok(Synced {
                pull,
                cursor,
                rejected,
                more,
                shares: Some(shares),
                ..Synced::default()
            });
        }
        let deletions: Vec<_> = valid
            .iter()
            .filter(|(kind, change, _)| {
                *kind == Kind::Tasks && change.data.is_none() && change.source_list.is_none()
            })
            .map(|(kind, change, _)| (*kind, change.id.clone()))
            .collect();
        if !deletions.is_empty() {
            // RSAuth uses the same connection pool. Open once before taking the sync lock.
            let groups = self.records.groups(user, &deletions).await?;
            let named_groups = changed_groups(&valid);
            return self
                .with_keys(user, &groups, Some(&named_groups), |job| {
                    self.exchange_records(user, cursor, valid, rejected, vault, job)
                })
                .await;
        }
        self.exchange_records(user, cursor, valid, rejected, vault, None)
            .await
    }

    async fn exchange_records(
        &self,
        user: Uuid,
        cursor: i64,
        valid: Vec<(Kind, Change, bool)>,
        mut rejected: Vec<Rejected>,
        vault: Option<VaultStatus>,
        job: Option<(OpenAccount, SharedTransaction)>,
    ) -> DomainResult<Synced<RawData>> {
        let (account, (mut transaction, groups)) = match job {
            Some((account, transaction)) => (Some(account), transaction),
            None => (
                None,
                self.records
                    .begin_shared(user, &changed_groups(&valid))
                    .await?,
            ),
        };
        let vault = account
            .as_ref()
            .map(|account| &account.status)
            .or(vault.as_ref());
        let shares = transaction.shares().await?;
        let keys: Vec<(Kind, String)> = valid
            .iter()
            .map(|(kind, change, _)| (*kind, change.id.clone()))
            .collect();
        let stored: HashMap<(Kind, String), Record> = transaction
            .lock(&keys)
            .await?
            .into_iter()
            .map(|record| ((record.kind, record.id.clone()), record))
            .collect();

        // A clock ahead of the server must not rewind a completed occurrence.
        // Query opaque metadata only for stale owner tasks, never on a normal pull.
        let stale_tasks: Vec<_> = valid
            .iter()
            .filter(|(kind, change, _)| {
                *kind == Kind::Tasks
                    && stored
                        .get(&(*kind, change.id.clone()))
                        .is_some_and(|row| row.data.is_some() && change.base != Some(row.seq))
            })
            .map(|(_, change, _)| change.id.clone())
            .collect();
        let protected = transaction.paired_receipts(&stale_tasks).await?;

        let lists = SharedLists::load(
            transaction.as_mut(),
            &shares,
            valid.iter().map(|(kind, change, _)| (*kind, change)),
            &stored,
        )
        .await?;

        let mut writes = Vec::new();
        let mut revived = Vec::new();
        let mut routed = Vec::new();
        let mut refused = Vec::new();
        for (position, (kind, mut change, create_if_missing)) in valid.into_iter().enumerate() {
            let current = stored.get(&(kind, change.id.clone()));
            let route = lists.route(kind, &change, current, create_if_missing);
            // Without a vault port (tests of the other rules) nothing is encrypted.
            let admitted = match &change.data {
                Some(data)
                    if self.vaults.is_some() && !route.as_ref().is_some_and(Route::refused) =>
                {
                    admit_record(&lists, vault, &groups, user, (kind, &change.id, data))
                }
                _ => Ok(()),
            };
            if let Err(refusal) = admitted {
                refused.push((
                    position,
                    Rejected {
                        kind: change.kind,
                        id: change.id,
                        reason: Reason::Invalid,
                        message: Some(refusal.to_string()),
                        code: Some(refusal.code()),
                        current: None,
                    },
                ));
                continue;
            }
            // An owner task can also move into a joined list. Protect the
            // source before that route has a chance to write its tombstone.
            let stale_receipt = kind == Kind::Tasks && protected.contains_key(&change.id);
            if let Some(route) = route
                && (!stale_receipt || route.refused())
            {
                routed.push((position, route, change));
                continue;
            }
            let verdict = if stale_receipt || (create_if_missing && current.is_some()) {
                Verdict::Conflict
            } else {
                judge_own_record(kind, &mut change, current)
            };
            match verdict {
                Verdict::Accept => {
                    revived.push(
                        change.data.is_some()
                            && current.is_some_and(|record| {
                                record.data.is_none() && change.base != Some(record.seq)
                            }),
                    );
                    writes.push(Write {
                        kind,
                        id: change.id,
                        data: change.data,
                        updated_at: change.updated_at,
                    });
                }
                Verdict::Conflict => refused.push((
                    position,
                    Rejected {
                        kind: change.kind,
                        id: change.id,
                        reason: Reason::Conflict,
                        message: None,
                        code: None,
                        current: current.cloned(),
                    },
                )),
            }
        }

        let RoutedWrites {
            mut accepted,
            rejected: routed_refusals,
            mut known,
        } = apply_routes(transaction.as_mut(), routed).await?;
        refused.extend(routed_refusals);
        refused.sort_unstable_by_key(|(position, _)| *position);
        rejected.extend(refused.into_iter().map(|(_, change)| change));
        let seqs = if writes.is_empty() {
            Vec::new()
        } else {
            let proofs = self
                .deletion_proofs(
                    transaction.as_mut(),
                    account.as_ref(),
                    &groups,
                    &stored,
                    &writes,
                )
                .await?;
            transaction.write_paired(&writes, &proofs).await?
        };
        accepted.extend(writes.into_iter().zip(&seqs).zip(revived).map(
            |((write, seq), revived)| Accepted {
                kind: write.kind,
                id: write.id,
                seq: *seq,
                revived,
            },
        ));
        known.extend(&seqs);

        let rows = transaction
            .pull_shared(cursor, &known, PULL_LIMIT + 1)
            .await?;
        let (pull, more) = pull_page(rows)?;
        transaction.commit().await?;

        let pulled = pull.last().map(|record| record.seq);
        let cursor = if more {
            pulled.unwrap_or(cursor)
        } else {
            accepted
                .iter()
                .map(|accepted| accepted.seq)
                .chain(pulled)
                .fold(cursor, i64::max)
        };
        Ok(Synced {
            cursor,
            accepted,
            rejected,
            pull,
            more,
            shares: Some(shares),
        })
    }

    /// Every live record of the user (deletions left out), read in one transaction.
    pub async fn load(&self, user: Uuid) -> DomainResult<Vec<Record>> {
        let mut transaction = self.records.begin(user).await?;
        let mut all = Vec::new();
        let mut after = 0;
        loop {
            let page = transaction.pull(after, &[], PULL_LIMIT).await?;
            let last = page.last().map(|record| record.seq);
            let full = page.len() >= PULL_LIMIT;
            all.extend(page.into_iter().filter(|record| record.data.is_some()));
            match last {
                Some(seq) if full => after = seq,
                _ => break,
            }
        }
        transaction.commit().await?;
        Ok(all)
    }

    /// Writes changes through the sync path, so each gets a `seq` and reaches every device. A
    /// change that fails a rule, or that lost a conflict, fails the whole call with a message the
    /// caller can show; changes accepted before it stay written.
    pub async fn write(&self, user: Uuid, changes: Vec<Change>) -> DomainResult<Vec<Accepted>> {
        // A cursor past every seq pulls nothing back.
        let synced = self.sync(user, i64::MAX, changes).await?;
        if let Some(rejected) = synced.rejected.first() {
            let message = match rejected.reason {
                Reason::Conflict => format!(
                    "The {} '{}' was changed somewhere else at the same time. Read it again and retry.",
                    rejected.kind, rejected.id
                ),
                Reason::Invalid => rejected
                    .message
                    .clone()
                    .unwrap_or_else(|| "The change is invalid.".to_owned()),
            };
            return Err(DomainError::validation(message));
        }
        Ok(synced.accepted)
    }

    pub async fn status(&self, user: Uuid) -> DomainResult<Status> {
        self.records.status(user).await
    }

    /// Deletes every record of the user. `confirm` must be `true`.
    pub async fn clear(&self, user: Uuid, confirm: bool) -> DomainResult<u64> {
        if !confirm {
            return Err(DomainError::validation(
                "Confirm deleting every record with \"confirm\": true.",
            )
            .with_field("confirm"));
        }
        self.records.clear(user).await
    }
}

fn pull_page(rows: Vec<(bool, Record<RawData>)>) -> DomainResult<(Vec<Record<RawData>>, bool)> {
    let mut bytes = 0;
    let mut pull = Vec::new();
    for (shared, record) in rows {
        bytes += record.data.as_ref().map_or(0, |data| data.get().len());
        // Always advance past a single oversized historical record.
        if pull.len() == PULL_LIMIT || (bytes > PULL_BYTES && !pull.is_empty()) {
            return Ok((pull, true));
        }
        // Members must still see only their allowed fields.
        pull.push(if shared {
            seen(record.decoded()?).encoded()?
        } else {
            record
        });
    }
    Ok((pull, false))
}

/// An account whose records the server does not read, refused with rule code `code`.
pub(super) fn encrypted_account(code: &'static str) -> DomainError {
    DomainError::business_rule(
        "This action needs a record the server can open. Check your account encryption settings.",
        code,
    )
}

/// Retains side effects recorded by the server before comparing an owned record's revision.
fn judge_own_record(kind: Kind, change: &mut Change, current: Option<&Record>) -> Verdict {
    crate::domains::sync::services::paired_label::preserve_links(kind, &mut change.data, current);
    let exact = preserve_receipt(kind, &mut change.data, current);
    if exact && current.is_some_and(|record| change.base != Some(record.seq)) {
        return Verdict::Conflict;
    }
    judge(change, current)
}

/// Whether a record may be stored: every account is encrypted, so data is an envelope under the
/// account's key, `current`, or under the group key of its list.
fn admit_record(
    lists: &SharedLists,
    current: Option<&VaultStatus>,
    groups: &HashMap<String, VaultStatus>,
    user: Uuid,
    (kind, id, data): (Kind, &str, &Value),
) -> Result<(), Refusal> {
    match group_of(data) {
        None => {
            admit(current, key_id(data))?;
            if kind == Kind::Projects && id != INBOX_ID {
                return Err(Refusal::OtherKey);
            }
            Ok(())
        }
        Some(_) if current.is_none() => Err(Refusal::NoVault),
        Some(_) if !lists.fits(user, kind, data) => Err(Refusal::OtherKey),
        Some(group) => match groups.get(group) {
            Some(key) => admit(Some(key), key_id(data)),
            None => Err(Refusal::OtherKey),
        },
    }
}

fn changed_groups(changes: &[(Kind, Change, bool)]) -> Vec<String> {
    let groups: HashSet<_> = changes
        .iter()
        .filter_map(|(_, change, _)| group_of(change.data.as_ref()?))
        .collect();
    groups.into_iter().map(str::to_owned).collect()
}

/// Splits pushed changes into valid ones (with their kind) and rejected ones. A record pushed
/// twice in one request keeps its first change; the later ones are rejected.
fn sort(push: Vec<SyncChange>) -> (Vec<(Kind, Change, bool)>, Vec<Rejected>) {
    let mut valid = Vec::new();
    let mut rejected = Vec::new();
    let mut seen = HashSet::new();
    for SyncChange {
        change,
        create_if_missing,
    } in push
    {
        let checked = change.check().and_then(|kind| {
            if create_if_missing
                && (change.data.is_none() || change.source_list.is_some() || change.base.is_some())
            {
                Err("Create if missing requires a live owned record without a base.".to_owned())
            } else if seen.insert((kind, change.id.clone())) {
                Ok(kind)
            } else {
                Err("The record appears more than once in this push.".to_owned())
            }
        });
        match checked {
            Ok(kind) => valid.push((kind, change, create_if_missing)),
            Err(message) => rejected.push(Rejected {
                kind: change.kind,
                id: change.id,
                reason: Reason::Invalid,
                message: Some(message),
                code: None,
                current: None,
            }),
        }
    }
    (valid, rejected)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::testing::MemoryRecords;

    fn label(id: &str, name: &str) -> Value {
        json!({ "id": id, "name": name, "createdAt": 1, "updatedAt": 2 })
    }

    fn change(kind: &str, id: &str, data: Option<Value>, updated_at: i64) -> Change {
        Change {
            source_list: None,
            kind: kind.to_owned(),
            id: id.to_owned(),
            data,
            updated_at,
            base: None,
        }
    }

    fn service() -> (SyncService, MemoryRecords) {
        let records = MemoryRecords::default();
        (SyncService::new(Arc::new(records.clone())), records)
    }

    fn user() -> Uuid {
        Uuid::from_u128(1)
    }

    #[tokio::test]
    async fn first_push_is_accepted_and_not_pulled_back() {
        let (service, _) = service();
        let synced = service
            .sync(
                user(),
                0,
                vec![change("labels", "l1", Some(label("l1", "Home")), 10)],
            )
            .await
            .expect("synced");
        assert_eq!(synced.accepted.len(), 1);
        assert_eq!(synced.accepted[0].seq, 1);
        assert!(synced.pull.is_empty());
        assert_eq!(synced.cursor, 1);
        assert!(!synced.more);
    }

    #[tokio::test]
    async fn other_devices_pull_the_change() {
        let (service, _) = service();
        let pushed = change("labels", "l1", Some(label("l1", "Home")), 10);
        service.sync(user(), 0, vec![pushed]).await.expect("pushed");
        let synced = service.sync(user(), 0, Vec::new()).await.expect("pulled");
        assert_eq!(synced.pull.len(), 1);
        assert_eq!(synced.pull[0].data, Some(label("l1", "Home")));
        assert_eq!(synced.pull[0].updated_at, 10);
        assert_eq!(synced.cursor, 1);
        let again = service.sync(user(), 1, Vec::new()).await.expect("pulled");
        assert!(again.pull.is_empty());
        assert_eq!(again.cursor, 1);
    }

    #[tokio::test]
    async fn users_never_see_each_other() {
        let (service, _) = service();
        let pushed = change("labels", "l1", Some(label("l1", "Home")), 10);
        service.sync(user(), 0, vec![pushed]).await.expect("pushed");
        let other = service
            .sync(Uuid::from_u128(2), 0, Vec::new())
            .await
            .expect("pulled");
        assert!(other.pull.is_empty());
        assert_eq!(
            service
                .status(Uuid::from_u128(2))
                .await
                .expect("status")
                .seq,
            0
        );
    }

    #[tokio::test]
    async fn a_stale_base_loses_to_a_later_server_copy() {
        let (service, _) = service();
        let first = change("labels", "l1", Some(label("l1", "Home")), 20);
        service.sync(user(), 0, vec![first]).await.expect("pushed");
        let stale = Change {
            base: None,
            ..change("labels", "l1", Some(label("l1", "Work")), 15)
        };
        let synced = service.sync(user(), 0, vec![stale]).await.expect("synced");
        assert!(synced.accepted.is_empty());
        let rejected = &synced.rejected[0];
        assert_eq!(rejected.reason, Reason::Conflict);
        let current = rejected.current.as_ref().expect("server copy");
        assert_eq!(current.data, Some(label("l1", "Home")));
        assert_eq!(current.seq, 1);
    }

    #[tokio::test]
    async fn a_matching_base_overwrites_and_gets_a_new_seq() {
        let (service, _) = service();
        let first = change("labels", "l1", Some(label("l1", "Home")), 20);
        service.sync(user(), 0, vec![first]).await.expect("pushed");
        let edit = Change {
            base: Some(1),
            ..change("labels", "l1", Some(label("l1", "Work")), 5)
        };
        let synced = service.sync(user(), 1, vec![edit]).await.expect("synced");
        assert_eq!(synced.accepted[0].seq, 2);
        assert_eq!(synced.cursor, 2);
    }

    #[tokio::test]
    async fn deletions_stay_as_tombstones() {
        let (service, _) = service();
        let first = change("labels", "l1", Some(label("l1", "Home")), 20);
        service.sync(user(), 0, vec![first]).await.expect("pushed");
        let delete = Change {
            base: Some(1),
            ..change("labels", "l1", None, 30)
        };
        service
            .sync(user(), 1, vec![delete])
            .await
            .expect("deleted");
        let synced = service.sync(user(), 0, Vec::new()).await.expect("pulled");
        assert_eq!(synced.pull.len(), 1);
        assert_eq!(synced.pull[0].data, None);
        let status = service.status(user()).await.expect("status");
        assert_eq!(status.seq, 2);
        assert_eq!(status.counts.get(&Kind::Labels), None);
    }

    #[tokio::test]
    async fn an_edit_says_when_it_wins_over_an_unseen_deletion() {
        let (service, _) = service();
        let first = change("labels", "l1", Some(label("l1", "Home")), 20);
        let created = service.sync(user(), 0, vec![first]).await.expect("pushed");
        assert!(!created.accepted[0].revived);
        let delete = Change {
            base: Some(1),
            ..change("labels", "l1", None, 30)
        };
        service
            .sync(user(), 1, vec![delete])
            .await
            .expect("deleted");
        let edit = |base| Change {
            base: Some(base),
            ..change("labels", "l1", Some(label("l1", "Work")), 40)
        };
        let synced = service
            .sync(user(), 1, vec![edit(1)])
            .await
            .expect("synced");
        assert!(synced.accepted[0].revived);

        // Undoing one's own deletion is not news to the device.
        let again = Change {
            base: Some(3),
            ..change("labels", "l1", None, 50)
        };
        service.sync(user(), 3, vec![again]).await.expect("deleted");
        let undo = service
            .sync(user(), 4, vec![edit(4)])
            .await
            .expect("undone");
        assert!(!undo.accepted[0].revived);
    }

    #[tokio::test]
    async fn invalid_changes_are_rejected_and_the_rest_apply() {
        let (service, _) = service();
        let synced = service
            .sync(
                user(),
                0,
                vec![
                    change("notes", "n1", None, 1),
                    change("labels", "l1", Some(label("l2", "Home")), 1),
                    change("labels", "l3", Some(label("l3", "Ok")), 1),
                    change("labels", "l3", Some(label("l3", "Twice")), 2),
                ],
            )
            .await
            .expect("synced");
        assert_eq!(synced.accepted.len(), 1);
        assert_eq!(synced.accepted[0].id, "l3");
        let reasons: Vec<_> = synced
            .rejected
            .iter()
            .map(|rejected| (rejected.id.as_str(), rejected.reason))
            .collect();
        assert_eq!(
            reasons,
            vec![
                ("n1", Reason::Invalid),
                ("l1", Reason::Invalid),
                ("l3", Reason::Invalid)
            ]
        );
        assert!(
            synced
                .rejected
                .iter()
                .all(|rejected| rejected.message.is_some())
        );
    }

    mod e2ee {
        use super::*;
        use crate::testing::e2ee::{FixedVault, envelope, kid};

        const OTHER: &str = "AQEBAQEBAQEBAQEBAQEBAQ";

        fn sealed(id: &str) -> Change {
            let data = envelope("labels", id, &label(id, "Home"));
            change("labels", id, Some(data), 5)
        }

        /// The refused ids with the codes the device acts on.
        fn refused(synced: &Synced) -> Vec<(&str, Option<&str>)> {
            synced
                .rejected
                .iter()
                .map(|rejected| (rejected.id.as_str(), rejected.code))
                .collect()
        }

        /// A service whose vault port the test controls.
        fn vaulted() -> (SyncService, Arc<FixedVault>) {
            let vault = Arc::new(FixedVault::default());
            let service =
                SyncService::new(Arc::new(MemoryRecords::default())).vaults(vault.clone());
            (service, vault)
        }

        #[tokio::test]
        async fn without_a_vault_nothing_is_stored() {
            let (service, _) = vaulted();
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![
                        change("labels", "l1", Some(label("l1", "Home")), 1),
                        sealed("l2"),
                    ],
                )
                .await
                .expect("synced");
            assert!(synced.accepted.is_empty());
            assert_eq!(
                refused(&synced),
                vec![
                    ("l1", Some("ENCRYPTION_REQUIRED")),
                    ("l2", Some("ENCRYPTION_NOT_SET_UP"))
                ]
            );
            assert_eq!(synced.rejected[0].reason, Reason::Invalid);
        }

        #[tokio::test]
        async fn content_is_stored_under_the_current_key_only() {
            let (service, vault) = vaulted();
            vault.set(Some(kid()));
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![
                        change("labels", "l1", Some(label("l1", "Home")), 1),
                        sealed("l2"),
                        change("labels", "l3", None, 2),
                    ],
                )
                .await
                .expect("synced");
            assert_eq!(refused(&synced), vec![("l1", Some("ENCRYPTION_REQUIRED"))]);
            let accepted: Vec<&str> = synced.accepted.iter().map(|a| a.id.as_str()).collect();
            assert_eq!(accepted, vec!["l2", "l3"]);

            vault.set(Some(OTHER.to_owned()));
            let synced = service
                .sync(user(), 0, vec![sealed("l4")])
                .await
                .expect("synced");
            assert_eq!(
                refused(&synced),
                vec![("l4", Some("ENCRYPTION_KEY_REPLACED"))]
            );
        }
    }

    #[tokio::test]
    async fn refuses_too_many_changes() {
        let (service, _) = service();
        let push = (0..=MAX_PUSH)
            .map(|index| change("labels", &format!("l{index}"), None, 1))
            .collect();
        let error = service.sync(user(), 0, push).await.expect_err("refused");
        assert_eq!(error.code(), "TOO_MANY_CHANGES");
    }

    #[tokio::test]
    async fn pages_the_pull_and_keeps_the_cursor_on_the_last_page() {
        let (service, _) = service();
        for batch in 0..3 {
            let push = (0..MAX_PUSH)
                .map(|index| {
                    let id = format!("l{batch}-{index}");
                    change("labels", &id, Some(label(&id, "x")), 1)
                })
                .collect();
            service.sync(user(), 0, push).await.expect("pushed");
        }
        // A push in the same request as a paged pull: its seq comes after every waiting record.
        let pushed = change("labels", "late", Some(label("late", "x")), 1);
        let first = service.sync(user(), 0, vec![pushed]).await.expect("page");
        assert!(first.more);
        assert_eq!(first.pull.len(), PULL_LIMIT);
        assert_eq!(first.cursor, 1000);
        let second = service
            .sync(user(), first.cursor, Vec::new())
            .await
            .expect("page");
        assert!(!second.more);
        assert_eq!(second.pull.len(), 501);
        assert_eq!(second.cursor, 1501);
    }

    #[tokio::test]
    async fn load_reads_every_live_record_across_pages() {
        let (service, _) = service();
        for batch in 0..3 {
            let push = (0..MAX_PUSH)
                .map(|index| {
                    let id = format!("l{batch}-{index}");
                    change("labels", &id, Some(label(&id, "x")), 1)
                })
                .collect();
            service.sync(user(), 0, push).await.expect("pushed");
        }
        let gone = Change {
            base: Some(1),
            ..change("labels", "l0-0", None, 5)
        };
        service.sync(user(), 0, vec![gone]).await.expect("deleted");
        assert_eq!(service.load(user()).await.expect("loaded").len(), 1499);
    }

    #[tokio::test]
    async fn write_fails_with_the_reason_of_a_rejected_change() {
        let (service, _) = service();
        let invalid = change("labels", "l1", Some(label("other", "x")), 1);
        let error = service
            .write(user(), vec![invalid])
            .await
            .expect_err("invalid");
        assert_eq!(error.code(), "VALIDATION_ERROR");
        assert!(error.to_string().contains("data.id"), "{error}");
    }

    #[tokio::test]
    async fn clear_needs_confirmation() {
        let (service, records) = service();
        let pushed = change("labels", "l1", Some(label("l1", "Home")), 10);
        service.sync(user(), 0, vec![pushed]).await.expect("pushed");
        let error = service.clear(user(), false).await.expect_err("refused");
        assert_eq!(error.code(), "VALIDATION_ERROR");
        assert_eq!(service.clear(user(), true).await.expect("cleared"), 1);
        assert_eq!(records.count(), 0);
    }

    #[tokio::test]
    async fn rejects_a_negative_cursor() {
        let (service, _) = service();
        let error = service
            .sync(user(), -1, Vec::new())
            .await
            .expect_err("refused");
        assert_eq!(error.code(), "VALIDATION_ERROR");
    }

    /// A device in the simulation: its copy of each record (data, the `seq` it last saw), the
    /// records it changed since its last sync, and its cursor.
    #[derive(Default)]
    struct Device {
        records: HashMap<String, (Option<Value>, Option<i64>, i64)>,
        pending: Vec<String>,
        cursor: i64,
    }

    impl Device {
        async fn sync(&mut self, service: &SyncService, user: Uuid) -> Synced {
            let push = self
                .pending
                .drain(..)
                .map(|id| {
                    let (data, seq, updated_at) = self.records[&id].clone();
                    Change {
                        base: seq,
                        ..change("labels", &id, data, updated_at)
                    }
                })
                .collect();
            let synced = service.sync(user, self.cursor, push).await.expect("synced");
            for accepted in &synced.accepted {
                if let Some(record) = self.records.get_mut(&accepted.id) {
                    record.1 = Some(accepted.seq);
                }
            }
            for rejected in &synced.rejected {
                assert_eq!(rejected.reason, Reason::Conflict, "{rejected:?}");
                let current = rejected.current.as_ref().expect("the server's copy");
                self.records.insert(
                    rejected.id.clone(),
                    (current.data.clone(), Some(current.seq), current.updated_at),
                );
            }
            for record in &synced.pull {
                self.records.insert(
                    record.id.clone(),
                    (record.data.clone(), Some(record.seq), record.updated_at),
                );
            }
            assert!(synced.cursor >= self.cursor, "the cursor never moves back");
            self.cursor = synced.cursor;
            synced
        }
    }

    /// Random edits, deletions, and syncs on several devices (a fixed seed per run, so a
    /// failure repeats): every accepted change gets a new, higher `seq`, no device pulls its own
    /// write back, and once every device synced twice with nothing pending, all of them hold
    /// exactly the server's records.
    #[tokio::test]
    async fn devices_converge_on_the_server_copy() {
        for seed in 1..=40u64 {
            let (service, _) = service();
            let mut devices: Vec<Device> = (0..3).map(|_| Device::default()).collect();
            let mut state = seed;
            let mut next = |bound: u64| {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                (state >> 33) % bound
            };
            let mut clock = 100;
            let mut last_seq = 0;
            for _ in 0..60 {
                let device = &mut devices[usize::try_from(next(3)).expect("small")];
                let id = format!("l{}", next(5));
                clock += 1 + i64::try_from(next(3)).expect("small");
                match next(4) {
                    0 => {
                        let seq = device.records.get(&id).and_then(|record| record.1);
                        device.records.insert(id.clone(), (None, seq, clock));
                        device.pending.retain(|pending| pending != &id);
                        device.pending.push(id);
                    }
                    1 => {
                        let synced = device.sync(&service, user()).await;
                        for accepted in &synced.accepted {
                            assert!(accepted.seq > last_seq, "seed {seed}");
                            last_seq = accepted.seq;
                        }
                        let accepted: HashSet<i64> = synced
                            .accepted
                            .iter()
                            .map(|accepted| accepted.seq)
                            .collect();
                        assert!(
                            synced
                                .pull
                                .iter()
                                .all(|record| !accepted.contains(&record.seq)),
                            "seed {seed}: a device pulled its own write"
                        );
                    }
                    _ => {
                        let mut data = label(&id, &format!("name-{clock}"));
                        data["updatedAt"] = json!(clock);
                        let seq = device.records.get(&id).and_then(|record| record.1);
                        device.records.insert(id.clone(), (Some(data), seq, clock));
                        device.pending.retain(|pending| pending != &id);
                        device.pending.push(id);
                    }
                }
            }
            for _ in 0..2 {
                for device in &mut devices {
                    device.sync(&service, user()).await;
                }
            }
            let server: HashMap<String, Value> = service
                .load(user())
                .await
                .expect("loaded")
                .into_iter()
                .filter_map(|record| record.data.map(|data| (record.id, data)))
                .collect();
            for (index, device) in devices.iter().enumerate() {
                assert!(device.pending.is_empty());
                let held: HashMap<String, Value> = device
                    .records
                    .iter()
                    .filter_map(|(id, (data, ..))| data.clone().map(|data| (id.clone(), data)))
                    .collect();
                assert_eq!(held, server, "seed {seed}, device {index}");
            }
        }
    }
}
