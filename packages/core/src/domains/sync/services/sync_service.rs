//! The sync use cases of the Taskies API (`docs/sync.md`): push and pull in one transaction,
//! status, and reset.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use uuid::Uuid;

use crate::domains::sync::entities::{
    Change, Kind, MAX_PUSH, PULL_LIMIT, Record, Verdict, Write, encrypted, judge, key_id,
    keyring_enabled,
};
use crate::domains::sync::repositories::{RecordRepository, Status, Vaults};
use crate::shared::errors::{DomainError, DomainResult};

/// The id of the keyring record (`docs/e2ee.md`).
pub const KEYRING: &str = "keyring";

/// Why plaintext is refused while end-to-end encryption is on.
pub const ENCRYPTION_ON: &str = "End-to-end encryption is on for this account: update the app and unlock encryption to sync this change.";
/// Why an envelope is refused while end-to-end encryption is off.
pub const ENCRYPTION_OFF: &str = "End-to-end encryption is off for this account.";
/// Why an envelope is refused when its key id is not the keyring's.
pub const OTHER_KEY: &str = "This record is encrypted with another key than the account's keyring: unlock encryption again to sync this change.";
/// Why a keyring is refused that would replace the key of an enabled keyring.
pub const OTHER_KEYRING: &str =
    "End-to-end encryption was turned on with another key on another device.";
/// Why a keyring change is refused once the account has a vault.
pub const KEYRING_MOVED: &str =
    "This account's encryption keys moved to its vault: update the app to change them.";
/// Why a keyring deletion is refused while the account has no vault.
pub const KEYRING_KEPT: &str =
    "The keyring cannot be deleted: turn end-to-end encryption off instead.";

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
}

#[derive(Clone, Debug, PartialEq)]
pub struct Rejected {
    /// The kind as pushed (it may be unknown).
    pub kind: String,
    pub id: String,
    pub reason: Reason,
    /// What was wrong, for [`Reason::Invalid`].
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
}

pub struct SyncService {
    records: Arc<dyn RecordRepository>,
    vaults: Option<Arc<dyn Vaults>>,
}

impl SyncService {
    pub fn new(records: Arc<dyn RecordRepository>) -> Self {
        Self {
            records,
            vaults: None,
        }
    }

    /// Reads the account's key vault: while the user has one, it decides whether content must
    /// be encrypted and with which key, and the keyring record is kept only for older devices.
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
        let mut transaction = self.records.begin(user).await?;
        let keyring = (Kind::Keyring, KEYRING.to_owned());
        let mut keys: Vec<(Kind, String)> = valid
            .iter()
            .map(|(kind, change)| (*kind, change.id.clone()))
            .collect();
        if !keys.contains(&keyring)
            && valid
                .iter()
                .any(|(kind, change)| kind.content() && change.data.is_some())
        {
            keys.push(keyring.clone());
        }
        let stored: HashMap<(Kind, String), Record> = transaction
            .lock(&keys)
            .await?
            .into_iter()
            .map(|record| ((record.kind, record.id.clone()), record))
            .collect();

        // The keyring decides whether content must be encrypted. `sort` puts a pushed keyring
        // first, so a device can turn encryption on or off and rewrite records in one request.
        // While it is on, the keyring's key id decides which key content must be encrypted with,
        // and a pushed keyring must keep it: only turning encryption off and on again makes a new
        // key. That keeps two devices that turn encryption on at once, or a device that missed
        // a later keyring, from mixing records of two keys or replacing the key.
        //
        // Once the account has a vault, the vault decides instead: encryption is on with the
        // vault's key id, the keyring is only served to older devices and accepts no change
        // but its deletion, which is refused without a vault (so a stolen session cannot use
        // it to turn encryption off).
        let stored_keyring = stored.get(&keyring).and_then(|record| record.data.as_ref());
        let mut enabled = vault.is_some() || keyring_enabled(stored_keyring);
        let mut kid = match &vault {
            Some(kid) => Some(kid.clone()),
            None => key_id(stored_keyring).map(str::to_owned),
        };
        let mut writes = Vec::new();
        for (kind, change) in valid {
            let current = stored.get(&(kind, change.id.clone()));
            let moved = match (&vault, &change.data) {
                (Some(_), Some(_)) => Some(KEYRING_MOVED),
                (None, None) => Some(KEYRING_KEPT),
                _ => None,
            };
            if let Some(message) = moved.filter(|_| kind == Kind::Keyring) {
                rejected.push(Rejected {
                    kind: change.kind,
                    id: change.id,
                    reason: Reason::Invalid,
                    message: Some(message.to_owned()),
                    current: None,
                });
                continue;
            }
            if kind == Kind::Keyring
                && vault.is_none()
                && enabled
                && key_id(change.data.as_ref()) != kid.as_deref()
            {
                rejected.push(Rejected {
                    kind: change.kind,
                    id: change.id,
                    reason: Reason::Conflict,
                    message: Some(OTHER_KEYRING.to_owned()),
                    current: current.cloned(),
                });
                continue;
            }
            let refusal = change
                .data
                .as_ref()
                .filter(|_| kind.content())
                .and_then(|data| match (encrypted(data), enabled) {
                    (false, true) => Some(ENCRYPTION_ON),
                    (true, false) => Some(ENCRYPTION_OFF),
                    (true, true) if key_id(Some(data)) != kid.as_deref() => Some(OTHER_KEY),
                    _ => None,
                });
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
            match judge(&change, current) {
                Verdict::Accept => {
                    if kind == Kind::Keyring && vault.is_none() {
                        enabled = keyring_enabled(change.data.as_ref());
                        kid = key_id(change.data.as_ref()).map(str::to_owned);
                    }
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
        let accepted: Vec<Accepted> = writes
            .into_iter()
            .zip(&seqs)
            .map(|(write, seq)| Accepted {
                kind: write.kind,
                id: write.id,
                seq: *seq,
            })
            .collect();

        let mut pull = transaction.pull(cursor, &seqs, PULL_LIMIT + 1).await?;
        let more = pull.len() > PULL_LIMIT;
        pull.truncate(PULL_LIMIT);
        transaction.commit().await?;

        let pulled = pull.last().map(|record| record.seq);
        let cursor = if more {
            pulled.unwrap_or(cursor)
        } else {
            seqs.iter().copied().chain(pulled).fold(cursor, i64::max)
        };
        Ok(Synced {
            cursor,
            accepted,
            rejected,
            pull,
            more,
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
    // The keyring first; the order of the rest stays.
    valid.sort_by_key(|(kind, _)| *kind != Kind::Keyring);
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

        fn keyring_change(enabled: bool, updated_at: i64) -> Change {
            change(
                "keyring",
                "keyring",
                Some(keyring(enabled, updated_at)),
                updated_at,
            )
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

        #[tokio::test]
        async fn without_a_keyring_plaintext_goes_and_envelopes_do_not() {
            let (service, _) = service();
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
        async fn the_keyring_goes_first_so_one_request_can_turn_encryption_on() {
            let (service, _) = service();
            // The keyring comes last in the push, but is applied first.
            let synced = service
                .sync(user(), 0, vec![sealed("l1"), keyring_change(true, 1)])
                .await
                .expect("synced");
            assert!(synced.rejected.is_empty(), "{:?}", synced.rejected);
            let kinds: Vec<_> = synced
                .accepted
                .iter()
                .map(|accepted| accepted.kind)
                .collect();
            assert_eq!(kinds, vec![Kind::Keyring, Kind::Labels]);
            // The keyring gets the lower seq, so devices pull it before the envelopes.
            assert!(synced.accepted[0].seq < synced.accepted[1].seq);
        }

        #[tokio::test]
        async fn with_encryption_on_plaintext_is_refused() {
            let (service, _) = service();
            service
                .sync(user(), 0, vec![keyring_change(true, 1)])
                .await
                .expect("on");
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![
                        change("labels", "l1", Some(label("l1", "Home")), 2),
                        sealed("l2"),
                        change("labels", "l3", None, 2),
                    ],
                )
                .await
                .expect("synced");
            let accepted: Vec<_> = synced
                .accepted
                .iter()
                .map(|accepted| accepted.id.as_str())
                .collect();
            assert_eq!(accepted, vec!["l2", "l3"]);
            assert_eq!(reasons(&synced), vec![("l1", Some(ENCRYPTION_ON))]);
            // The keyring itself is never encrypted.
            let again = service
                .sync(user(), 0, vec![keyring_change(true, 3)])
                .await
                .expect("rewrap");
            assert_eq!(again.accepted.len(), 1);
        }

        #[tokio::test]
        async fn turning_encryption_off_allows_plaintext_in_the_same_request() {
            let (service, _) = service();
            service
                .sync(user(), 0, vec![keyring_change(true, 1), sealed("l1")])
                .await
                .expect("on");
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![
                        change("labels", "l1", Some(label("l1", "Home")), 9),
                        keyring_change(false, 9),
                        sealed("l2"),
                    ],
                )
                .await
                .expect("off");
            let accepted: Vec<_> = synced
                .accepted
                .iter()
                .map(|accepted| accepted.id.as_str())
                .collect();
            assert_eq!(accepted, vec!["keyring", "l1"]);
            assert_eq!(reasons(&synced), vec![("l2", Some(ENCRYPTION_OFF))]);
        }

        #[tokio::test]
        async fn a_losing_keyring_push_does_not_change_the_rule() {
            let (service, _) = service();
            service
                .sync(user(), 0, vec![keyring_change(true, 10)])
                .await
                .expect("on");
            // An older keyring change loses the conflict, so encryption stays on.
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![
                        keyring_change(false, 5),
                        change("labels", "l1", Some(label("l1", "Home")), 5),
                    ],
                )
                .await
                .expect("synced");
            assert!(synced.accepted.is_empty());
            assert_eq!(synced.rejected[0].reason, Reason::Conflict);
            assert_eq!(synced.rejected[1].message.as_deref(), Some(ENCRYPTION_ON));
        }

        /// A keyring change, or an envelope of label `id`, under another key id.
        fn other_key(mut change: Change) -> Change {
            if let Some(data) = change.data.as_mut() {
                data["kid"] = serde_json::json!(taskies_crypto::encoding::encode(&[42; 16]));
            }
            change
        }

        #[tokio::test]
        async fn a_second_key_cannot_replace_an_enabled_keyring() {
            let (service, _) = service();
            service
                .sync(user(), 0, vec![keyring_change(true, 1), sealed("l1")])
                .await
                .expect("on");
            // Another device turned encryption on at the same time, with a later clock.
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![other_key(keyring_change(true, 50)), other_key(sealed("l2"))],
                )
                .await
                .expect("synced");
            assert!(synced.accepted.is_empty(), "{:?}", synced.accepted);
            assert_eq!(synced.rejected[0].reason, Reason::Conflict);
            assert_eq!(synced.rejected[0].message.as_deref(), Some(OTHER_KEYRING));
            let current = synced.rejected[0]
                .current
                .as_ref()
                .expect("current keyring");
            assert_eq!(current.data, Some(keyring(true, 1)));
            assert_eq!(reasons(&synced)[1], ("l2", Some(OTHER_KEY)));
            // Nor can a device that missed it turn encryption off with its old key.
            let synced = service
                .sync(user(), 0, vec![other_key(keyring_change(false, 60))])
                .await
                .expect("synced");
            assert_eq!(synced.rejected[0].reason, Reason::Conflict);
        }

        #[tokio::test]
        async fn a_new_key_is_fine_after_encryption_was_off() {
            let (service, _) = service();
            service
                .sync(user(), 0, vec![keyring_change(true, 1)])
                .await
                .expect("on");
            service
                .sync(user(), 0, vec![keyring_change(false, 2)])
                .await
                .expect("off");
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![other_key(keyring_change(true, 3)), other_key(sealed("l1"))],
                )
                .await
                .expect("on again");
            assert!(synced.rejected.is_empty(), "{:?}", synced.rejected);
            // Envelopes of the old key are refused from now on.
            let synced = service
                .sync(user(), 0, vec![sealed("l2")])
                .await
                .expect("synced");
            assert_eq!(reasons(&synced), vec![("l2", Some(OTHER_KEY))]);
        }

        /// A service whose vault port the test controls.
        fn vaulted() -> (SyncService, Arc<FixedVault>) {
            let vault = Arc::new(FixedVault::default());
            let service =
                SyncService::new(Arc::new(MemoryRecords::default())).vaults(vault.clone());
            (service, vault)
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
                    ],
                )
                .await
                .expect("synced");
            assert_eq!(reasons(&synced), vec![("l1", Some(ENCRYPTION_ON))]);
            assert_eq!(synced.accepted.len(), 1);

            vault.set(Some(encode(&[1; 16])));
            let synced = service
                .sync(user(), 0, vec![sealed("l3")])
                .await
                .expect("synced");
            assert_eq!(reasons(&synced), vec![("l3", Some(OTHER_KEY))]);
        }

        #[tokio::test]
        async fn a_vault_wins_over_a_keyring_that_says_off() {
            let (service, vault) = vaulted();
            service
                .sync(user(), 0, vec![keyring_change(true, 1)])
                .await
                .expect("on");
            vault.set(Some(kid()));
            let synced = service
                .sync(user(), 0, vec![keyring_change(false, 2)])
                .await
                .expect("synced");
            assert_eq!(reasons(&synced), vec![("keyring", Some(KEYRING_MOVED))]);
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![change("labels", "l1", Some(label("l1", "Home")), 3)],
                )
                .await
                .expect("synced");
            assert_eq!(reasons(&synced), vec![("l1", Some(ENCRYPTION_ON))]);
        }

        #[tokio::test]
        async fn with_a_vault_the_keyring_can_be_deleted_and_encryption_stays_on() {
            let (service, vault) = vaulted();
            service
                .sync(user(), 0, vec![keyring_change(true, 1)])
                .await
                .expect("on");
            vault.set(Some(kid()));
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![
                        change("keyring", "keyring", None, 2),
                        change("labels", "l1", Some(label("l1", "Home")), 2),
                        sealed("l2"),
                    ],
                )
                .await
                .expect("synced");
            assert_eq!(reasons(&synced), vec![("l1", Some(ENCRYPTION_ON))]);
            let accepted: Vec<&str> = synced.accepted.iter().map(|a| a.id.as_str()).collect();
            assert_eq!(accepted, vec!["keyring", "l2"]);

            // Without the vault and the keyring, encryption is off.
            vault.set(None);
            let synced = service
                .sync(
                    user(),
                    0,
                    vec![change("labels", "l1", Some(label("l1", "Home")), 4)],
                )
                .await
                .expect("synced");
            assert!(synced.rejected.is_empty());
        }

        #[tokio::test]
        async fn the_keyring_cannot_be_deleted() {
            let (service, _) = service();
            service
                .sync(user(), 0, vec![keyring_change(true, 1)])
                .await
                .expect("on");
            let synced = service
                .sync(user(), 0, vec![change("keyring", "keyring", None, 2)])
                .await
                .expect("synced");
            assert!(synced.accepted.is_empty());
            assert_eq!(reasons(&synced), vec![("keyring", Some(KEYRING_KEPT))]);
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
                        let mut data = label(&id, &format!("name {clock}"));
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
