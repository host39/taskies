//! The sync use cases of the Taskies API (`docs/sync.md`): push and pull in one transaction,
//! status, and reset.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use uuid::Uuid;

use crate::domains::sharing::{Role, Share};
use crate::domains::sync::entities::{
    Change, Kind, MAX_PUSH, PULL_LIMIT, Record, Verdict, Write, encrypted, judge, key_id,
};
use crate::domains::sync::repositories::{RecordRepository, Status, Vaults};
use crate::domains::sync::services::shared_lists::{Outcome, SharedLists, seen};
use crate::shared::errors::{DomainError, DomainResult};

/// Why plaintext is refused while end-to-end encryption is on.
pub const ENCRYPTION_ON: &str =
    "End-to-end encryption is on for this account: unlock encryption to sync this change.";
/// Why an envelope is refused while end-to-end encryption is off.
pub const ENCRYPTION_OFF: &str = "End-to-end encryption is off for this account.";
/// Why an envelope is refused when its key id is not the vault's.
pub const OTHER_KEY: &str = "This record is encrypted with another key than the account's key vault: unlock encryption again to sync this change.";
/// Why a keyring deletion is refused: devices that hold the key need it to tell a genuine "off".
pub const KEYRING_KEPT: &str = "The keyring cannot be deleted.";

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
    /// The server's copy, for [`Reason::Conflict`].
    pub current: Option<Record>,
}

/// The answer to one sync request.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Synced {
    pub cursor: i64,
    pub accepted: Vec<Accepted>,
    pub rejected: Vec<Rejected>,
    pub pull: Vec<Record>,
    pub more: bool,
    /// The shared lists the account can reach now; `None` for a paired edit, which does not look.
    pub shares: Option<Vec<Share>>,
}

pub struct SyncService {
    pub(super) records: Arc<dyn RecordRepository>,
    vaults: Option<Arc<dyn Vaults>>,
}

impl SyncService {
    pub fn new(records: Arc<dyn RecordRepository>) -> Self {
        Self {
            records,
            vaults: None,
        }
    }

    /// Reads the account's key vault: while the user has one, content must be encrypted with its
    /// key, and without one it must be plaintext.
    pub fn vaults(mut self, vaults: Arc<dyn Vaults>) -> Self {
        self.vaults = Some(vaults);
        self
    }

    /// The key id of the user's vault, `None` without one (or without a vault port).
    pub async fn vault(&self, user: Uuid) -> DomainResult<Option<String>> {
        match &self.vaults {
            Some(vaults) => vaults.kid(user).await,
            None => Ok(None),
        }
    }

    /// Applies `push` and pulls the records after `cursor`, in one transaction.
    ///
    /// `cursor` in the answer covers the accepted changes only when `more` is `false`: while
    /// more records wait, it stops at the last pulled one, and the accepted changes come back in
    /// a later pull (their seqs are higher than every waiting record).
    pub async fn sync(&self, user: Uuid, cursor: i64, push: Vec<Change>) -> DomainResult<Synced> {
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

        let (valid, mut rejected) = sort(push);
        // Read before the transaction: the vault lives in rsauth's tables, and a vault created or
        // removed during this request is seen by the next one (devices change it before or
        // after the rewrite, never in the middle of a push).
        let vault = self.vault(user).await?;
        let mut transaction = self.records.begin_shared(user).await?;
        let mut shares = transaction.shares().await?;
        if vault.is_some() && shares.iter().any(|share| share.role != Role::Owner) {
            // An encrypted account must not send plaintext, which shared lists need.
            transaction.leave_lists().await?;
            shares.retain(|share| share.role == Role::Owner);
        }
        let keys: Vec<(Kind, String)> = valid
            .iter()
            .map(|(kind, change)| (*kind, change.id.clone()))
            .collect();
        let stored: HashMap<(Kind, String), Record> = transaction
            .lock(&keys)
            .await?
            .into_iter()
            .map(|record| ((record.kind, record.id.clone()), record))
            .collect();

        let lists = SharedLists::load(transaction.as_mut(), &shares, &valid, &stored).await?;

        // The vault decides whether content must be encrypted, and with which key: with one,
        // only envelopes of its key id are accepted; without one, only plaintext. The keyring
        // record (a sealed "off" for a key id) decides nothing here; it is never deleted, so
        // devices that hold the key can always find it.
        let mut writes = Vec::new();
        let mut revived = Vec::new();
        let mut accepted = Vec::new();
        // Seqs the device need not pull: it holds what they stand for.
        let mut known = Vec::new();
        for (kind, mut change) in valid {
            let current = stored.get(&(kind, change.id.clone()));
            let refusal = if kind == Kind::Keyring {
                change.data.is_none().then_some(KEYRING_KEPT)
            } else {
                change
                    .data
                    .as_ref()
                    .filter(|_| kind.content())
                    .and_then(|data| match (encrypted(data), &vault) {
                        (false, Some(_)) => Some(ENCRYPTION_ON),
                        (true, None) => Some(ENCRYPTION_OFF),
                        (true, Some(kid)) if key_id(Some(data)) != Some(kid.as_str()) => {
                            Some(OTHER_KEY)
                        }
                        _ => None,
                    })
            };
            if let Some(message) = refusal {
                rejected.push(Rejected {
                    kind: change.kind,
                    id: change.id,
                    reason: Reason::Invalid,
                    message: Some(message.to_owned()),
                    current: None,
                });
                continue;
            }
            if let Some(route) = lists.route(kind, &change, current) {
                match route.apply(transaction.as_mut(), change).await? {
                    Outcome::Accepted { change, seqs } => {
                        accepted.push(change);
                        known.extend(seqs);
                    }
                    Outcome::Rejected(refused) => rejected.push(refused),
                }
                continue;
            }
            crate::domains::sync::services::paired_label::preserve_links(
                kind,
                &mut change.data,
                current,
            );
            let exact = super::occurrences::preserve_receipt(kind, &mut change.data, current);
            let verdict = if exact && current.is_some_and(|record| change.base != Some(record.seq))
            {
                Verdict::Conflict
            } else {
                judge(&change, current)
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
                Verdict::Conflict => rejected.push(Rejected {
                    kind: change.kind,
                    id: change.id,
                    reason: Reason::Conflict,
                    message: None,
                    current: current.cloned(),
                }),
            }
        }

        let seqs = if writes.is_empty() {
            Vec::new()
        } else {
            transaction.write(&writes).await?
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

        let mut rows = transaction
            .pull_shared(cursor, &known, PULL_LIMIT + 1)
            .await?;
        let more = rows.len() > PULL_LIMIT;
        rows.truncate(PULL_LIMIT);
        transaction.commit().await?;
        let pull: Vec<Record> = rows
            .into_iter()
            .map(|(shared, record)| if shared { seen(record) } else { record })
            .collect();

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

/// Splits pushed changes into valid ones (with their kind) and rejected ones. A record pushed
/// twice in one request keeps its first change; the later ones are rejected.
fn sort(push: Vec<Change>) -> (Vec<(Kind, Change)>, Vec<Rejected>) {
    let mut valid = Vec::new();
    let mut rejected = Vec::new();
    let mut seen = HashSet::new();
    for change in push {
        let checked = change.check().and_then(|kind| {
            if seen.insert((kind, change.id.clone())) {
                Ok(kind)
            } else {
                Err("The record appears more than once in this push.".to_owned())
            }
        });
        match checked {
            Ok(kind) => valid.push((kind, change)),
            Err(message) => rejected.push(Rejected {
                kind: change.kind,
                id: change.id,
                reason: Reason::Invalid,
                message: Some(message),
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
        use taskies_crypto::encoding::encode;

        use crate::testing::e2ee::{FixedVault, envelope, keyring, kid};

        fn keyring_change(updated_at: i64) -> Change {
            change("keyring", "keyring", Some(keyring(updated_at)), updated_at)
        }

        fn sealed(id: &str) -> Change {
            change(
                "labels",
                id,
                Some(envelope("labels", id, &label(id, "Home"), None)),
                5,
            )
        }

        fn reasons(synced: &Synced) -> Vec<(&str, Option<&str>)> {
            synced
                .rejected
                .iter()
                .map(|rejected| (rejected.id.as_str(), rejected.message.as_deref()))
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
        async fn without_a_vault_plaintext_goes_and_envelopes_do_not() {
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
            assert_eq!(synced.accepted.len(), 1);
            assert_eq!(reasons(&synced), vec![("l2", Some(ENCRYPTION_OFF))]);
            assert_eq!(synced.rejected[0].reason, Reason::Invalid);
        }

        #[tokio::test]
        async fn a_vault_turns_encryption_on_with_its_key_id() {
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
            assert_eq!(reasons(&synced), vec![("l1", Some(ENCRYPTION_ON))]);
            let accepted: Vec<&str> = synced.accepted.iter().map(|a| a.id.as_str()).collect();
            assert_eq!(accepted, vec!["l2", "l3"]);

            vault.set(Some(encode(&[1; 16])));
            let synced = service
                .sync(user(), 0, vec![sealed("l4")])
                .await
                .expect("synced");
            assert_eq!(reasons(&synced), vec![("l4", Some(OTHER_KEY))]);
        }

        #[tokio::test]
        async fn the_keyring_decides_nothing() {
            let (service, vault) = vaulted();
            vault.set(Some(kid()));
            // An "off" keyring is accepted, never encrypted, while the vault keeps encryption on.
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![
                        keyring_change(1),
                        change("labels", "l1", Some(label("l1", "Home")), 1),
                    ],
                )
                .await
                .expect("synced");
            assert_eq!(synced.accepted.len(), 1);
            assert_eq!(reasons(&synced), vec![("l1", Some(ENCRYPTION_ON))]);
            // Without the vault, encryption is off, whatever the keyring says.
            vault.set(None);
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![
                        change("labels", "l1", Some(label("l1", "Home")), 2),
                        sealed("l2"),
                    ],
                )
                .await
                .expect("synced");
            assert_eq!(reasons(&synced), vec![("l2", Some(ENCRYPTION_OFF))]);
        }

        #[tokio::test]
        async fn keyring_changes_are_judged_like_records() {
            let (service, _) = vaulted();
            service
                .sync(user(), 0, vec![keyring_change(10)])
                .await
                .expect("off");
            // An older keyring without a matching base loses, with the stored one as current.
            let synced = service
                .sync(user(), 0, vec![keyring_change(5)])
                .await
                .expect("synced");
            assert_eq!(synced.rejected[0].reason, Reason::Conflict);
            let current = synced.rejected[0].current.as_ref().expect("current");
            assert_eq!(current.data, Some(keyring(10)));
        }

        #[tokio::test]
        async fn the_keyring_cannot_be_deleted() {
            let (service, vault) = vaulted();
            service
                .sync(user(), 0, vec![keyring_change(1)])
                .await
                .expect("off");
            for kid in [None, Some(kid())] {
                vault.set(kid);
                let synced = service
                    .sync(user(), 0, vec![change("keyring", "keyring", None, 2)])
                    .await
                    .expect("synced");
                assert!(synced.accepted.is_empty());
                assert_eq!(reasons(&synced), vec![("keyring", Some(KEYRING_KEPT))]);
            }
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
