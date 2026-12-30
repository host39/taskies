//! Changes that touch a list others share with the caller (`docs/sync.md`, "Shared Lists"). The
//! records of a shared list live in the owner's account, so such a change is checked against the
//! caller's role there and written there.

use std::collections::{HashMap, HashSet};

use serde_json::Value;
use uuid::Uuid;

use taskies_domain::sync::shareable;

use crate::domains::sharing::{Role, Share, group_of, list_of, member_change, member_view};
use crate::domains::sync::entities::{Change, Kind, Record, Verdict, Write, judge};
use crate::domains::sync::repositories::RecordTransaction;
use crate::domains::sync::services::occurrences::preserve_receipt;
use crate::domains::sync::services::sync_service::{Accepted, Reason, Rejected};
use crate::shared::errors::{DomainError, DomainResult};

/// Why a viewer's change is refused.
const READ_ONLY: &str = "You can only view this list.";
/// Why a member's change to the list itself is refused.
const OWNER_ONLY: &str = "Only the owner can change a shared list.";
/// Why a change to a list the caller left is refused.
const LEFT: &str = "This list is no longer shared with you.";
const CHANGED_LIST: &str =
    "This record belongs to a different list. Review it before editing again.";

type Key = (Kind, String);

/// A stored record as members of its list get it.
pub(super) fn seen(record: Record) -> Record {
    let data = record
        .data
        .as_ref()
        .and_then(|data| member_view(record.kind, data));
    Record { data, ..record }
}

/// The lists the caller joined, with the stored records a push touches in them.
pub(super) struct SharedLists {
    joined: HashMap<String, Share>,
    /// The groups of the encrypted lists the caller can reach, by list.
    groups: HashMap<String, String>,
    records: HashMap<Key, (Uuid, Record)>,
    departed: HashSet<String>,
}

impl SharedLists {
    pub(super) async fn load<'a>(
        transaction: &mut dyn RecordTransaction,
        shares: &[Share],
        push: impl Iterator<Item = (Kind, &'a Change)>,
        own: &HashMap<Key, Record>,
    ) -> DomainResult<Self> {
        let joined: HashMap<String, Share> = shares
            .iter()
            .filter(|share| share.role != Role::Owner)
            .map(|share| (share.list.clone(), share.clone()))
            .collect();
        let groups = shares
            .iter()
            .filter_map(|share| Some((share.list.clone(), share.group.clone()?)))
            .collect();
        // A live record of the caller's own always wins over a shared one with the same id, so
        // nobody can slip a record in front of it.
        let open: Vec<_> = push
            .filter(|(kind, change)| {
                shareable(*kind) && !live(own.get(&(*kind, change.id.clone())))
            })
            .collect();
        let keys: Vec<Key> = open
            .iter()
            .map(|(kind, change)| (*kind, change.id.clone()))
            .collect();
        let records = if joined.is_empty() || keys.is_empty() {
            HashMap::new()
        } else {
            transaction
                .shared_records(&keys)
                .await?
                .into_iter()
                .map(|(owner, record)| ((record.kind, record.id.clone()), (owner, record)))
                .collect()
        };
        let mut unknown: Vec<String> = open
            .iter()
            .filter_map(|(kind, change)| destination(*kind, change))
            .filter(|list| !joined.contains_key(*list))
            .map(str::to_owned)
            .collect();
        unknown.sort_unstable();
        unknown.dedup();
        let departed = if unknown.is_empty() {
            HashSet::new()
        } else {
            transaction.departed(&unknown).await?.into_iter().collect()
        };
        Ok(Self {
            joined,
            groups,
            records,
            departed,
        })
    }

    /// Whether `data` may name the group it names. A list keeps its group, and only its owner's
    /// first record under one gives it a group.
    pub(super) fn fits(&self, kind: Kind, data: &Value) -> bool {
        let Some(list) = list_of(kind, data) else {
            return true;
        };
        match self.groups.get(list) {
            Some(group) => group_of(data) == Some(group),
            None => group_of(data).is_none() || !self.joined.contains_key(list),
        }
    }

    /// What to do with a change that touches a shared list; `None` for one that stays within the
    /// caller's own records.
    pub(super) fn route(
        &self,
        kind: Kind,
        change: &Change,
        own: Option<&Record>,
        create_if_missing: bool,
    ) -> Option<Route> {
        if !shareable(kind) {
            return None;
        }
        let mine = own.filter(|record| record.data.is_some());
        let theirs = match mine {
            Some(_) => None,
            None => self.records.get(&(kind, change.id.clone())),
        };
        let target = destination(kind, change);
        let into = target.and_then(|list| self.joined.get(list));
        // The visible copy can change while a device is offline. Never infer the
        // origin from the destination, the record id or its changing sequence.
        let source = theirs
            .and_then(|(_, record)| record.data.as_ref())
            .and_then(|data| list_of(kind, data));
        let current = || {
            mine.cloned()
                .or_else(|| theirs.map(|(_, record)| seen(record.clone())))
        };
        if source != change.source_list.as_deref() || (theirs.is_some() && source.is_none()) {
            let left = change
                .source_list
                .as_ref()
                .is_some_and(|id| !self.joined.contains_key(id));
            return Some(Route::refuse(
                kind,
                current(),
                if left { LEFT } else { CHANGED_LIST },
            ));
        }
        if theirs.is_none() && into.is_none() {
            let left = mine.is_none() && target.is_some_and(|list| self.departed.contains(list));
            return left.then(|| Route::refuse(kind, None, LEFT));
        }
        if kind == Kind::Projects {
            return Some(Route::refuse(kind, current(), OWNER_ONLY));
        }
        if create_if_missing {
            return Some(Route::refuse(
                kind,
                current(),
                "Only records you own can be restored.",
            ));
        }
        let from = source.map(|list| {
            self.joined
                .get(list)
                .is_some_and(|share| share.role.can_edit())
        });
        if from == Some(false) || into.is_some_and(|share| !share.role.can_edit()) {
            return Some(Route::refuse(kind, current(), READ_ONLY));
        }
        Some(Route {
            kind,
            plan: Plan::Write {
                source: match (mine, theirs) {
                    (Some(record), _) => Source::Own(record.clone()),
                    (None, Some((owner, record))) => Source::Shared(*owner, record.clone()),
                    (None, None) => Source::New,
                },
                into: into.map(|share| share.owner),
            },
        })
    }
}

fn live(record: Option<&Record>) -> bool {
    record.is_some_and(|record| record.data.is_some())
}

/// The list a change puts its record in; `None` for a deletion.
fn destination(kind: Kind, change: &Change) -> Option<&str> {
    list_of(kind, change.data.as_ref()?)
}

/// Where the record is now.
enum Source {
    Own(Record),
    /// In a list of this account, which the caller may edit.
    Shared(Uuid, Record),
    New,
}

impl Source {
    /// The record as the caller may see it.
    fn current(&self) -> Option<Record> {
        match self {
            Self::Own(record) => Some(record.clone()),
            Self::Shared(_, record) => Some(seen(record.clone())),
            Self::New => None,
        }
    }
}

enum Plan {
    Refuse {
        current: Option<Record>,
        message: &'static str,
    },
    /// Store the record in the account `into`, or in the caller's own for `None`.
    Write { source: Source, into: Option<Uuid> },
}

pub(super) struct Route {
    kind: Kind,
    plan: Plan,
}

pub(super) enum Outcome {
    /// `seqs` are the writes the caller's device need not pull.
    Accepted {
        change: Accepted,
        seqs: Vec<i64>,
    },
    Rejected(Rejected),
}

impl Route {
    /// Whether the change is refused whatever it holds.
    pub(super) fn refused(&self) -> bool {
        matches!(self.plan, Plan::Refuse { .. })
    }

    fn refuse(kind: Kind, current: Option<Record>, message: &'static str) -> Self {
        Self {
            kind,
            plan: Plan::Refuse { current, message },
        }
    }

    /// Writes the change where it belongs. The caller's role was checked by
    /// [`SharedLists::route`].
    pub(super) async fn apply(
        self,
        transaction: &mut dyn RecordTransaction,
        mut change: Change,
    ) -> DomainResult<Outcome> {
        let kind = self.kind;
        let (source, into) = match self.plan {
            Plan::Refuse { current, message } => {
                return Ok(rejected(kind, &change, current, Some(message)));
            }
            Plan::Write { source, into } => (source, into),
        };
        let stored = match &source {
            Source::Own(record) | Source::Shared(_, record) => Some(record),
            Source::New => None,
        };
        if judge(&change, stored) == Verdict::Conflict {
            return Ok(rejected(kind, &change, source.current(), None));
        }

        // An edit within one owner's lists changes the record in place.
        if let (Source::Shared(owner, record), Some(target)) = (&source, into)
            && *owner == target
        {
            let sent = change.data.clone();
            if let Some(sent) = &sent {
                change.data = Some(stored_change(kind, sent, record.data.as_ref())?);
            }
            let exact = preserve_receipt(kind, &mut change.data, Some(record));
            if exact && change.base != Some(record.seq) {
                return Ok(rejected(kind, &change, source.current(), None));
            }
            let seq = write(
                transaction,
                Some(target),
                kind,
                &change,
                change.data.clone(),
            )
            .await?;
            let same = sent.is_some_and(|sent| held(kind, &sent, change.data.as_ref()));
            return Ok(accepted(kind, change, seq, same, Vec::new(), false));
        }

        let mut revived = false;
        if let Some(owner) = into {
            // The owner may have a record with this id that the caller cannot see: one in
            // another list, or a deleted one.
            let hidden = transaction
                .lock_in(owner, &[(kind, change.id.clone())])
                .await?
                .into_iter()
                .next();
            if let Some(hidden) = hidden {
                let lost = matches!(source, Source::New)
                    && judge(&change, Some(&hidden)) == Verdict::Conflict;
                if hidden.data.is_some() || lost {
                    return Ok(rejected(kind, &change, source.current(), None));
                }
                revived = matches!(source, Source::New) && change.base != Some(hidden.seq);
            }
        }

        // A move: the record goes from where it was first, then arrives.
        let gone = match source {
            Source::Own(_) => Some(write(transaction, None, kind, &change, None).await?),
            Source::Shared(owner, _) => {
                Some(write(transaction, Some(owner), kind, &change, None).await?)
            }
            Source::New => None,
        };
        let seqs: Vec<i64> = gone.into_iter().collect();
        let Some(mut data) = change.data.take() else {
            let seq = seqs.first().copied().unwrap_or_default();
            return Ok(accepted(kind, change, seq, true, seqs, false));
        };
        let sent = data.clone();
        if into.is_some() {
            data = stored_change(kind, &sent, None)?;
        }
        let mut data = Some(data);
        preserve_receipt(kind, &mut data, None);
        let same = into.is_none() || held(kind, &sent, data.as_ref());
        let seq = write(transaction, into, kind, &change, data).await?;
        Ok(accepted(kind, change, seq, same, seqs, revived))
    }
}

fn stored_change(kind: Kind, sent: &Value, current: Option<&Value>) -> DomainResult<Value> {
    // `Change::check` parsed the data as this kind before.
    member_change(kind, sent, current)
        .ok_or_else(|| DomainError::internal("sync.shared.change.unreadable", kind.as_str()))
}

/// Whether the device that sent `sent` holds what members now get of `stored`. When it does not
/// (it sent a label, say), it pulls the record like everyone else.
fn held(kind: Kind, sent: &Value, stored: Option<&Value>) -> bool {
    stored.and_then(|data| member_view(kind, data)).as_ref() == Some(sent)
}

async fn write(
    transaction: &mut dyn RecordTransaction,
    owner: Option<Uuid>,
    kind: Kind,
    change: &Change,
    data: Option<Value>,
) -> DomainResult<i64> {
    let writes = [Write {
        kind,
        id: change.id.clone(),
        data,
        updated_at: change.updated_at,
    }];
    let seqs = match owner {
        Some(owner) => transaction.write_in(owner, &writes).await?,
        None => transaction.write(&writes).await?,
    };
    seqs.into_iter()
        .next()
        .ok_or_else(|| DomainError::internal("sync.shared.write.missing", change.id.clone()))
}

fn accepted(
    kind: Kind,
    change: Change,
    seq: i64,
    held: bool,
    mut seqs: Vec<i64>,
    revived: bool,
) -> Outcome {
    if held {
        seqs.push(seq);
    }
    Outcome::Accepted {
        change: Accepted {
            kind,
            id: change.id,
            seq,
            revived,
        },
        seqs,
    }
}

/// A refused change answers with what the device should hold instead: the stored record, or a
/// deletion for one the caller cannot see.
fn rejected(
    kind: Kind,
    change: &Change,
    current: Option<Record>,
    message: Option<&str>,
) -> Outcome {
    Outcome::Rejected(Rejected {
        kind: change.kind.clone(),
        id: change.id.clone(),
        reason: Reason::Conflict,
        message: message.map(str::to_owned),
        code: None,
        current: Some(current.unwrap_or(Record {
            kind,
            id: change.id.clone(),
            data: None,
            seq: 0,
            updated_at: change.updated_at,
        })),
    })
}
