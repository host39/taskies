//! The account's records, in memory only: what the sync API pulled and what the tools wrote.
//!
//! Every cache starts with an account key. Each pulled record must open under the current
//! key, a retired key or the corresponding list's group key. Only validated records reach
//! the tools. Every write is sealed before it leaves the client.

use std::fmt;

use std::collections::{BTreeMap, BTreeSet};

use rsauth::vault::{Access, Envelope, Keys, Random, VaultError};
use serde_json::{Value, json};
use taskies_crypto::{Part, Shared};
use taskies_domain::sync::{
    INBOX_ID, Kind, Parts, join_incoming, list_of, member_view, shareable, split,
};
use taskies_tools::{Put, Record};

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};
use crate::lists::{Lists, Seen};

/// The sync API's limit of changes per request.
pub const BATCH: usize = 500;

struct Entry {
    seq: i64,
    data: Value,
    /// The owner when this member copy was read. A missing tombstone cannot turn it
    /// into a record of the caller or of another owner with the same list ID.
    source: Option<String>,
}

/// The account's current key first, which seals every write, then the keys it replaced, which
/// still open records that no device encrypted again yet, and the keys of shared lists.
struct Sealer {
    access: Access,
    keys: Vec<Keys>,
    lists: Lists,
}

/// Why a record is left out.
enum Closed {
    /// Its group is not open yet, or not known to be its list's.
    Waits(String),
    Refused(&'static str),
    Invalid,
    Outdated,
}

impl From<VaultError> for Closed {
    fn from(_: VaultError) -> Self {
        Self::Refused("does not open")
    }
}

impl Sealer {
    /// Opens with whichever key of the account sealed the envelope.
    fn any(&self, open: impl Fn(&Keys) -> Result<Value, VaultError>) -> Result<Value, VaultError> {
        self.keys
            .iter()
            .map(open)
            .find(|opened| !matches!(opened, Err(VaultError::OtherKey)))
            .unwrap_or(Err(VaultError::OtherKey))
    }

    fn open(
        &mut self,
        kind: &str,
        id: &str,
        data: &Value,
        previous: Option<&Entry>,
    ) -> Result<Value, Closed> {
        if !taskies_crypto::claims(data) {
            return Err(Closed::Refused("not an envelope"));
        }
        if taskies_crypto::claims_shared(data) {
            return self.open_shared(kind, id, &taskies_crypto::parse_shared(data)?, previous);
        }
        let envelope = taskies_crypto::parse(data)?;
        let mut opened = self.any(|keys| taskies_crypto::open(keys, kind, id, &envelope))?;
        let parsed = Kind::parse(kind).ok_or(Closed::Refused("unknown kind"))?;
        parsed
            .check_incoming(id, &opened)
            .map_err(|_| Closed::Invalid)?;
        if parsed == Kind::Attachments
            && let Some(data) = opened.as_object_mut()
        {
            // The tools use attachment metadata and never open the file.
            data.remove("key");
        }
        if list_of(parsed, &opened).is_some_and(|list| list != INBOX_ID) {
            return Err(Closed::Refused("list record under the account key"));
        }
        Ok(opened)
    }

    fn open_shared(
        &mut self,
        kind: &str,
        id: &str,
        data: &Shared,
        previous: Option<&Entry>,
    ) -> Result<Value, Closed> {
        if data.list == INBOX_ID {
            return Err(Closed::Refused("the Inbox cannot be shared"));
        }
        let (keys, outdated) = match self.lists.admit(&data.group, &data.shared.kid) {
            Ok(keys) => (keys, false),
            Err(VaultError::OtherKey) => {
                let Some(keys) = self.lists.key(&data.group, &data.shared.kid) else {
                    return Err(Closed::Waits(data.group.clone()));
                };
                (keys, true)
            }
            Err(error) => return Err(error.into()),
        };
        let shared = taskies_crypto::open_part(&keys, Part::Shared, kind, id, &data.shared)?;
        let parsed = Kind::parse(kind).ok_or(Closed::Refused("unknown kind"))?;
        let mut own = match &data.own {
            None => Value::Null,
            Some(envelope) => {
                self.any(|keys| taskies_crypto::open_part(keys, Part::Own, kind, id, envelope))?
            }
        };
        let mut own = own.as_object_mut().map(std::mem::take).unwrap_or_default();
        let proof = own.remove("group");
        let mut opened = join_incoming(parsed, id, &data.list, Parts { shared, own })
            .map_err(|_| Closed::Invalid)?;
        if parsed == Kind::Projects {
            opened["inbox"] = Value::Bool(false);
        }
        // A join may repeat an old record with a new sequence. Check its shared fields
        // before replacing an entry under a retired key.
        if outdated {
            let copy = previous
                .filter(|entry| list_of(parsed, &entry.data) == Some(data.list.as_str()))
                .and_then(|entry| split(parsed, &entry.data));
            if !copy
                .zip(split(parsed, &opened))
                .is_some_and(|(old, new)| old.shared == new.shared)
            {
                return Err(Closed::Outdated);
            }
        }
        // The account-authenticated project proof wins over conflicting share metadata.
        // Never expose it as a user field or accept it in place of a canonical group.
        let claims = parsed == Kind::Projects
            && id == data.list
            && proof.as_ref().and_then(Value::as_str) == Some(data.group.as_str())
            && self.lists.own_group(id).as_deref() == Some(data.group.as_str());
        if claims {
            self.lists.claim(id);
        } else {
            if parsed == Kind::Projects && !self.lists.joined(id) {
                return Err(Closed::Invalid);
            }
            if self.lists.group(&data.list).as_deref() != Some(&data.group) {
                // A task can precede the project that disproves a conflicting share hint.
                if parsed != Kind::Projects
                    && self.lists.joined(&data.list)
                    && self.lists.own_group(&data.list).as_deref() == Some(&data.group)
                {
                    return Err(Closed::Waits(data.group.clone()));
                }
                return Err(Closed::Invalid);
            }
            if !self.lists.joined(&data.list) {
                self.lists.claim(&data.list);
            }
        }
        Ok(opened)
    }

    /// Only the Inbox and records outside lists may use the account envelope.
    fn seal(
        &self,
        random: &mut dyn Random,
        kind: &str,
        id: &str,
        data: &Value,
    ) -> BridgeResult<Value> {
        let own = &self.keys[0];
        let parsed = Kind::parse(kind)
            .ok_or_else(|| BridgeError::Internal(format!("unknown kind {kind}")))?;
        let list = list_of(parsed, data);
        if shareable(parsed) && list.is_none() {
            return Err(BridgeError::Internal(format!("missing list on {kind}")));
        }
        let sealed = match list {
            Some(list) if list != INBOX_ID => {
                let (group, keys) = self.lists.seals(own, list).ok_or_else(|| {
                    BridgeError::Refused("The key of this list cannot be used here at the moment. Open Taskies on a device, let it sync, then try again.".into())
                })?;
                let mut parts = split(parsed, data)
                    .ok_or_else(|| BridgeError::Internal(format!("a tool wrote a bad {kind}")))?;
                if parsed == Kind::Projects {
                    if id != list || self.lists.joined(list) {
                        return Err(BridgeError::Refused(
                            "Only the owner can change a list.".into(),
                        ));
                    }
                    parts.own.insert("group".into(), json!(group));
                }
                let mut part = |keys: &Keys, part: Part, data: &Value| {
                    taskies_crypto::seal_part(keys, random, part, kind, id, data).map_err(internal)
                };
                let shared = part(keys, Part::Shared, &parts.shared)?;
                let private = if self.lists.joined(list) || parts.own.is_empty() {
                    None
                } else {
                    Some(part(own, Part::Own, &Value::Object(parts.own))?)
                };
                serde_json::to_value(Shared {
                    list: list.to_owned(),
                    group,
                    shared,
                    own: private,
                })
            }
            _ => serde_json::to_value::<Envelope>(
                taskies_crypto::seal(own, random, kind, id, data).map_err(internal)?,
            ),
        };
        sealed.map_err(internal)
    }
}

fn internal(error: impl fmt::Display) -> BridgeError {
    BridgeError::Internal(error.to_string())
}

/// The sharing checks retained between hosted tool calls. No account keys, group keys,
/// or record bodies survive in this state.
#[derive(Default)]
pub struct Bindings {
    lists: Lists,
    pinned: BTreeSet<String>,
    sharing: Option<Seen>,
}

impl fmt::Debug for Bindings {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Bindings")
            .field("pinned", &self.pinned.len())
            .finish_non_exhaustive()
    }
}

pub struct Cache {
    sealer: Sealer,
    /// The highest `seq` seen.
    pub cursor: i64,
    records: BTreeMap<(String, String), Entry>,
    /// Previously verified joined list IDs when the application evicts the underlying rows.
    pinned: BTreeSet<String>,
    /// Records left out because they did not open, since the last [`Cache::take_skipped`].
    skipped: usize,
    /// Pulled records of shared lists whose group is not open, and that group.
    waiting: BTreeMap<(String, String), (String, Value)>,
    /// The sharing key this device opened last.
    pub sharing: Option<Seen>,
}

impl fmt::Debug for Cache {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Cache")
            .field("cursor", &self.cursor)
            .field("records", &self.records.len())
            .finish_non_exhaustive()
    }
}

/// How a push went.
#[derive(Debug, Default, PartialEq)]
pub struct Pushed {
    /// More records wait on the server: pull again.
    pub more: bool,
    /// What the server refused, readable (`tasks t1: conflict`).
    pub refused: Vec<String>,
}

impl Cache {
    /// A cache for an account with end-to-end encryption, under the vault's key and the ones
    /// it replaced.
    pub fn sealed(keys: Keys, older: Vec<Keys>, access: Access) -> Self {
        let keys = std::iter::once(keys).chain(older).collect();
        Self {
            sealer: Sealer {
                keys,
                access,
                lists: Lists::default(),
            },
            cursor: 0,
            records: BTreeMap::new(),
            pinned: BTreeSet::new(),
            skipped: 0,
            waiting: BTreeMap::new(),
            sharing: None,
        }
    }

    /// Release record bodies without forgetting the account keys, sharing revision or
    /// previously checked list ownership. The next tool must pull from the beginning.
    pub fn discard_records(&mut self) {
        self.pinned.extend(
            self.records
                .keys()
                .filter(|(kind, id)| {
                    kind == Kind::Projects.as_str() && self.sealer.lists.joined(id)
                })
                .map(|(_, id)| id.clone()),
        );
        self.sealer.lists.release_keys();
        self.records.clear();
        self.waiting.clear();
        self.skipped = 0;
        self.cursor = 0;
    }

    /// Move ownership checks into a fresh cache, or back out after a hosted tool finishes.
    /// Always drop open groups before their list bindings can leave the call.
    pub fn swap_bindings(&mut self, bindings: &mut Bindings) {
        self.sealer.lists.release_keys();
        std::mem::swap(&mut self.sealer.lists, &mut bindings.lists);
        std::mem::swap(&mut self.pinned, &mut bindings.pinned);
        std::mem::swap(&mut self.sharing, &mut bindings.sharing);
    }

    /// The account's current key. Retired keys can only open earlier records.
    pub(crate) fn key(&self) -> &Keys {
        &self.sealer.keys[0]
    }

    /// Who can open the account, which decides how strictly shared lists are checked.
    pub fn access(&self) -> Access {
        self.sealer.access
    }

    /// The groups that records wait for.
    pub fn wanted(&self) -> BTreeSet<String> {
        self.waiting
            .values()
            .map(|(group, _)| group.clone())
            .collect()
    }

    /// How many records wait for a group that does not open.
    pub fn waiting(&self) -> usize {
        self.waiting.len()
    }

    /// Read a complete key round for the current account.
    pub async fn read_keys(&mut self, server: &impl Api, token: &str) -> BridgeResult<()> {
        let Sealer {
            access,
            keys,
            lists,
        } = &mut self.sealer;
        lists
            .read(server, token, &keys[0], *access, &mut self.sharing)
            .await
    }

    pub(crate) fn before_records(&self) -> BTreeMap<String, String> {
        self.sealer.lists.before_records()
    }

    pub(crate) fn after_records(&mut self, before: &BTreeMap<String, String>) {
        self.sealer.lists.after_records(before, &self.wanted());
    }

    /// Whether a write needs fresh list keys.
    pub(crate) fn names_group(&self, puts: &[Put]) -> bool {
        puts.iter()
            .filter_map(|put| list_of(Kind::parse(&put.kind)?, put.data.as_ref()?))
            .any(|list| list != INBOX_ID)
    }

    pub(crate) async fn prepare_keys(
        &mut self,
        server: &impl Api,
        token: &str,
        puts: &[Put],
    ) -> BridgeResult<()> {
        if !self.names_group(puts) {
            return Ok(());
        }
        self.read_keys(server, token).await?;
        let new_lists = puts
            .iter()
            .filter(|put| {
                put.kind == Kind::Projects.as_str()
                    && put.id != INBOX_ID
                    && put.data.as_ref().and_then(|row| row["id"].as_str()) == Some(&put.id)
                    && !self.sealer.lists.joined(&put.id)
                    && !self
                        .records
                        .contains_key(&(put.kind.clone(), put.id.clone()))
                    && !self
                        .waiting
                        .contains_key(&(put.kind.clone(), put.id.clone()))
            })
            .map(|put| put.id.clone())
            .collect::<BTreeSet<_>>();
        if !new_lists.is_empty() {
            let Sealer {
                access,
                keys,
                lists,
            } = &mut self.sealer;
            lists
                .create(
                    server,
                    token,
                    &keys[0],
                    *access,
                    &new_lists,
                    &mut self.sharing,
                )
                .await?;
        }
        Ok(())
    }

    /// Retry waiting rows after the next key round.
    pub fn retry(&mut self) {
        for (_, item) in std::mem::take(&mut self.waiting).into_values() {
            self.store(&item);
        }
    }

    /// Stores one page of a pull (`pull` of `POST /api/v1/sync`) and the response's cursor.
    /// Returns `more`.
    pub fn pull(&mut self, response: &Value) -> BridgeResult<bool> {
        if let Some(shares) = response["shares"].as_array() {
            let records = &self.records;
            let project = |list: &str| (Kind::Projects.as_str().to_owned(), list.to_owned());
            self.sealer.lists.set_joined(shares, |list| {
                self.pinned.contains(list) || records.contains_key(&project(list))
            });
        }
        for item in response["pull"].as_array().into_iter().flatten() {
            self.store(item);
        }
        if let Some(cursor) = response["cursor"].as_i64() {
            self.cursor = self.cursor.max(cursor);
        }
        Ok(response["more"].as_bool().unwrap_or(false))
    }

    /// The records for the tools.
    pub fn records(&self) -> Vec<Record> {
        let readable = self.sealer.lists.readable();
        self.records
            .iter()
            .filter(|(key, _)| !self.waiting.contains_key(*key))
            .filter(|((kind, _), entry)| {
                entry.source.as_deref().is_none_or(|owner| {
                    Kind::parse(kind)
                        .and_then(|kind| list_of(kind, &entry.data))
                        .is_some_and(|list| readable.get(list).copied() == Some(owner))
                })
            })
            .map(|((kind, id), entry)| Record {
                kind: kind.clone(),
                id: id.clone(),
                data: Some(entry.data.clone()),
                joined: kind == Kind::Projects.as_str() && entry.source.is_some(),
            })
            .collect()
    }

    /// The push items for the tools' writes, with the `seq` the record had when read as `base`;
    /// each record is sealed under the account or group key.
    pub fn changes(&self, puts: &[Put], random: &mut dyn Random) -> BridgeResult<Vec<Value>> {
        puts.iter()
            .map(|put| {
                let data = match &put.data {
                    None => Value::Null,
                    Some(_) if put.kind == "attachments" => {
                        return Err(BridgeError::Internal(format!(
                            "a tool tried to write a {} record",
                            put.kind
                        )));
                    }
                    Some(data) => self.sealer.seal(random, &put.kind, &put.id, data)?,
                };
                let previous = self.records.get(&(put.kind.clone(), put.id.clone()));
                let base = previous.map(|entry| entry.seq);
                let mut change = json!({
                    "kind": put.kind,
                    "id": put.id,
                    "data": data,
                    "updatedAt": put.updated_at,
                    "base": base,
                });
                if let Some(entry) = previous
                    && let Some(kind) = Kind::parse(&put.kind)
                    && let Some(list) = list_of(kind, &entry.data)
                    && let Some(owner) = entry.source.as_deref()
                {
                    if self.sealer.lists.joined_owner(list) != Some(owner)
                        || self.sealer.lists.seals(self.key(), list).is_none()
                    {
                        return Err(BridgeError::Refused(
                            "The source list cannot be edited.".into(),
                        ));
                    }
                    change["sourceList"] = json!(list);
                }
                Ok(change)
            })
            .collect()
    }

    /// Applies the answer to a push of `puts`: accepted writes take their new `seq`, a refused
    /// write takes the server's copy, and the pulled records are stored.
    pub fn settle(&mut self, puts: &[Put], response: &Value) -> BridgeResult<Pushed> {
        let mut pushed = Pushed::default();
        for accepted in response["accepted"].as_array().into_iter().flatten() {
            let (Some(kind), Some(id), Some(seq)) = (
                accepted["kind"].as_str(),
                accepted["id"].as_str(),
                accepted["seq"].as_i64(),
            ) else {
                continue;
            };
            let key = (kind.to_owned(), id.to_owned());
            match puts
                .iter()
                .rfind(|put| put.kind == kind && put.id == id)
                .and_then(|put| put.data.clone())
            {
                Some(data) => {
                    let entry = self.kept(kind, seq, data);
                    self.records.insert(key, entry);
                }
                None => {
                    self.records.remove(&key);
                }
            }
        }
        for rejected in response["rejected"].as_array().into_iter().flatten() {
            let kind = rejected["kind"].as_str().unwrap_or("record");
            let id = rejected["id"].as_str().unwrap_or("");
            let reason = rejected["message"]
                .as_str()
                .or_else(|| rejected["reason"].as_str())
                .unwrap_or("refused");
            pushed
                .refused
                .push(brief(&format!("{kind} {id}: {reason}")));
            let current = &rejected["current"];
            if current.is_object() {
                self.store(&json!({
                    "kind": kind,
                    "id": id,
                    "data": current["data"],
                    "seq": current["seq"],
                }));
            }
        }
        pushed.more = self.pull(response)?;
        Ok(pushed)
    }

    /// How many pulled records were left out since the last call.
    pub fn take_skipped(&mut self) -> usize {
        std::mem::take(&mut self.skipped)
    }

    /// What is left of a write: the owner's private fields never reach a list of somebody else.
    fn kept(&self, kind: &str, seq: i64, data: Value) -> Entry {
        let parsed = Kind::parse(kind);
        let source = parsed
            .and_then(|kind| list_of(kind, &data))
            .and_then(|list| self.sealer.lists.joined_owner(list))
            .map(str::to_owned);
        let data = parsed
            .filter(|_| source.is_some())
            .and_then(|kind| member_view(kind, &data))
            .unwrap_or(data);
        Entry { seq, data, source }
    }

    fn store(&mut self, item: &Value) {
        let (Some(kind), Some(id)) = (item["kind"].as_str(), item["id"].as_str()) else {
            return;
        };
        // The cursor moves with the response's `cursor` only: a refused write's copy can carry
        // a `seq` above records this device has not pulled yet.
        let Some(parsed) = Kind::parse(kind) else {
            self.skipped += 1;
            return;
        };
        let seq = item["seq"].as_i64().unwrap_or(0);
        let key = (kind.to_owned(), id.to_owned());
        let data = &item["data"];
        self.waiting.remove(&key);
        if data.is_null() {
            if parsed == Kind::Projects {
                self.pinned.remove(id);
            }
            self.records.remove(&key);
            return;
        }
        match self.sealer.open(kind, id, data, self.records.get(&key)) {
            Ok(data) => {
                let entry = self.kept(kind, seq, data);
                self.records.insert(key, entry);
            }
            Err(Closed::Outdated) => {
                tracing::warn!(
                    kind,
                    list = data["list"].as_str(),
                    "client.records.outdated"
                );
                self.skipped += 1;
            }
            Err(Closed::Waits(group)) => {
                self.waiting.insert(key, (group, item.clone()));
            }
            Err(Closed::Invalid) => {
                tracing::warn!(kind, list = data["list"].as_str(), "client.records.invalid");
                self.skipped += 1;
            }
            Err(Closed::Refused(why)) => {
                tracing::warn!(kind, why, "client.records.skipped");
                self.skipped += 1;
                self.records.remove(&key);
            }
        }
    }
}

/// Server text for the model, on one line and at most 200 characters: the server is not
/// trusted to talk to the model at length.
pub fn brief(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(200)
        .collect()
}

#[cfg(test)]
mod tests {
    use crate::support::{Group, Server};
    use rsauth::vault::{DataKey, Kid};

    use super::*;

    fn keys(byte: u8) -> Keys {
        Keys::new(DataKey::new([byte; 32]), Kid::new([byte; 16]))
    }

    fn cache() -> Cache {
        Cache::sealed(keys(9), vec![keys(8)], Access::Server)
    }

    fn sealed_with(byte: u8, kind: &str, id: &str, data: &Value) -> Value {
        let mut random = |bytes: &mut [u8]| bytes.fill(1);
        let envelope =
            taskies_crypto::seal(&keys(byte), &mut random, kind, id, data).expect("seal");
        serde_json::to_value(envelope).expect("json")
    }

    fn sealed(kind: &str, id: &str, data: &Value) -> Value {
        sealed_with(9, kind, id, data)
    }

    #[test]
    fn pull_opens_envelopes_and_skips_the_rest() {
        let mut cache = cache();
        let label = json!({ "id": "l1", "name": "Home", "createdAt": 1, "updatedAt": 1 });
        let old = json!({ "id": "l4", "name": "Home", "createdAt": 1, "updatedAt": 1 });
        let more = cache
            .pull(&json!({
                "cursor": 9,
                "more": true,
                "pull": [
                    { "kind": "labels", "id": "l1", "data": sealed("labels", "l1", &label), "seq": 3 },
                    { "kind": "labels", "id": "l2", "data": { "id": "l2", "name": "Plain" }, "seq": 4 },
                    { "kind": "labels", "id": "l3", "data": sealed("labels", "l1", &label), "seq": 5 },
                    { "kind": "labels", "id": "l4", "data": sealed_with(8, "labels", "l4", &old), "seq": 6 },
                    { "kind": "labels", "id": "l5", "data": sealed_with(7, "labels", "l5", &label), "seq": 7 },
                ],
            }))
            .expect("pull");
        assert!(more);
        assert_eq!(cache.cursor, 9);
        let records = cache.records();
        // The current key's record, and one under the key it replaced.
        let ids: Vec<_> = records.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, vec!["l1", "l4"]);
        assert_eq!(records[1].data, Some(old));
        // The plaintext record, the one moved from another id, and the one of an unknown key.
        assert_eq!(cache.take_skipped(), 3);
    }

    #[test]
    fn writes_are_sealed_with_their_base() {
        let mut cache = cache();
        let label = json!({ "id": "l1", "name": "Home", "createdAt": 1, "updatedAt": 1 });
        cache
            .pull(&json!({ "cursor": 3, "pull": [
                { "kind": "labels", "id": "l1", "data": sealed("labels", "l1", &label), "seq": 3 },
            ] }))
            .expect("pull");
        let renamed = json!({ "id": "l1", "name": "House" });
        let puts = vec![
            Put {
                kind: "labels".into(),
                id: "l1".into(),
                data: Some(renamed.clone()),
                updated_at: 10,
            },
            Put {
                kind: "tasks".into(),
                id: "t1".into(),
                data: None,
                updated_at: 10,
            },
        ];
        let mut random = |bytes: &mut [u8]| bytes.fill(2);
        let changes = cache.changes(&puts, &mut random).expect("changes");
        assert_eq!(changes[0]["base"], 3);
        assert_eq!(changes[1]["base"], Value::Null);
        assert_eq!(changes[1]["data"], Value::Null);
        let envelope = taskies_crypto::parse(&changes[0]["data"]).expect("envelope");
        assert!(!changes[0]["data"].to_string().contains("House"));
        assert_eq!(
            taskies_crypto::open(&keys(9), "labels", "l1", &envelope).expect("open"),
            renamed
        );

        let pushed = cache
            .settle(
                &puts,
                &json!({ "cursor": 11, "accepted": [{ "kind": "labels", "id": "l1", "seq": 11 }],
                         "rejected": [], "pull": [], "more": false }),
            )
            .expect("settle");
        assert_eq!(pushed, Pushed::default());
        assert_eq!(cache.records()[0].data, Some(renamed));
        let again = cache.changes(&puts[..1], &mut random).expect("changes");
        assert_eq!(again[0]["base"], 11);
    }

    #[test]
    fn shared_lists_use_their_groups_key() {
        for own in [true, false] {
            let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
            let mut server = Server::new(keys(9));
            let group = if own {
                server.create("p1", true)
            } else {
                server.join("p1")
            };
            let id = group.id.clone();
            let shared = |kind: &str, record: &str, shared: Value, own: Option<Value>| {
                let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
                let mut part = |keys: &Keys, part, data: &Value| {
                    taskies_crypto::seal_part(keys, &mut random, part, kind, record, data)
                        .expect("seal")
                };
                json!(Shared {
                    list: "p1".into(),
                    group: id.clone(),
                    shared: part(&group.keys, Part::Shared, &shared),
                    own: own.map(|own| part(&keys(9), Part::Own, &own)),
                })
            };
            let project = json!({ "id": "p1", "name": "Home", "createdAt": 1, "updatedAt": 1 });
            let task = json!({ "id": "t1", "projectId": "p1", "title": "Milk", "labels": [],
                           "createdAt": 1, "updatedAt": 1 });
            let put = |data: &Value| Put {
                kind: "tasks".into(),
                id: "t1".into(),
                data: Some(data.clone()),
                updated_at: 2,
            };
            let pull = |own: bool| {
                let part = |own_part: Value| own.then_some(own_part);
                json!({
                    "cursor": 2,
                    "shares": [{ "id": "p1", "role": if own { "owner" } else { "editor" },
                                 "owner": if own {crate::support::ACCOUNT} else {crate::support::OWNER}, "group": id }],
                    "pull": [
                        { "kind": "projects", "id": "p1", "seq": 1,
                          "data": shared("projects", "p1", project.clone(), part(json!({"group":id}))) },
                        { "kind": "tasks", "id": "t1", "seq": 2,
                          "data": shared("tasks", "t1", task.clone(), part(json!({ "labels": ["l1"] }))) },
                        // The server put a record of the list under another one's id.
                        { "kind": "tasks", "id": "t2", "seq": 2,
                          "data": shared("tasks", "t2", json!({ "id": "t2", "projectId": "p2" }), None) },
                    ],
                })
            };

            let mut cache = cache();
            cache.pull(&pull(own)).expect("pull");
            assert!(cache.records().is_empty());
            assert_eq!(cache.wanted(), BTreeSet::from([id.clone()]));
            server.read(&mut cache).expect("round");
            cache.retry();
            assert_eq!((cache.waiting(), cache.take_skipped()), (0, 1));
            let records = cache.records();
            assert_eq!(records.len(), 2);
            assert_eq!(records[0].joined, !own);
            let labels = if own { json!(["l1"]) } else { json!([]) };
            let data = records[1].data.clone().expect("task");
            assert_eq!(data["labels"], labels);
            assert!(
                records[0]
                    .data
                    .as_ref()
                    .expect("project")
                    .get("group")
                    .is_none()
            );

            let mut renamed = data;
            renamed["title"] = json!("Oat milk");
            renamed["labels"] = json!(["l2"]);
            let puts = [put(&renamed)];
            assert!(cache.names_group(&puts));
            let changes = cache.changes(&puts, &mut random).expect("changes");
            assert!(!changes[0].to_string().contains("Oat milk"));
            let sent = taskies_crypto::parse_shared(&changes[0]["data"]).expect("shared");
            let view =
                taskies_crypto::open_part(&group.keys, Part::Shared, "tasks", "t1", &sent.shared)
                    .expect("open");
            assert_eq!(
                (&view["title"], &view["labels"]),
                (&json!("Oat milk"), &json!([]))
            );
            assert_eq!(sent.own.is_some(), own);

            let answer =
                json!({ "cursor": 3, "accepted": [{ "kind": "tasks", "id": "t1", "seq": 3 }] });
            cache.settle(&puts, &answer).expect("settle");
            let kept = cache.records()[1].data.clone().expect("task");
            assert_eq!(kept["labels"], if own { json!(["l2"]) } else { json!([]) });
        }
    }

    #[test]
    fn a_shared_list_only_takes_records_of_its_own_group() {
        let mut server = Server::new(keys(9));
        let (right, other) = (server.join("p1"), server.create("other", true));
        let row = |group: &Group, kind: &str, id: &str, data: Value, seq: i64| {
            let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
            let sealed = Shared {
                list: "p1".into(),
                group: group.id.clone(),
                shared: taskies_crypto::seal_part(
                    &group.keys,
                    &mut random,
                    Part::Shared,
                    kind,
                    id,
                    &data,
                )
                .expect("seal"),
                own: None,
            };
            json!({ "kind": kind, "id": id, "seq": seq, "data": sealed })
        };
        let task = |id: &str| json!({ "id": id, "projectId": "p1", "title": id, "createdAt": 1, "updatedAt": 1 });
        let shares = |group: &Group| json!([{ "id": "p1", "role": "editor", "owner": crate::support::OWNER, "group": group.id }]);

        let mut cache = cache();
        cache
            .pull(&json!({ "cursor": 2, "shares": shares(&right), "pull": [
                row(&right, "projects", "p1", json!({ "id": "p1", "name": "Home", "createdAt": 1, "updatedAt": 1 }), 1),
                row(&right, "tasks", "t1", task("t1"), 2),
            ] }))
            .expect("pull");
        server.read(&mut cache).expect("round");
        cache.retry();
        assert_eq!(cache.records().len(), 2);

        // The server names another group for the list, and has a record of it.
        cache
            .pull(&json!({ "cursor": 3, "shares": shares(&other), "pull": [
                row(&other, "tasks", "t2", task("t2"), 3),
            ] }))
            .expect("pull");
        assert_eq!((cache.records().len(), cache.take_skipped()), (2, 1));
        let puts = [Put {
            kind: "tasks".into(),
            id: "t1".into(),
            data: Some(task("t1")),
            updated_at: 4,
        }];
        assert!(cache.names_group(&puts));
        assert_eq!(cache.sealer.lists.group("p1"), Some(right.id));
    }

    #[test]
    fn rejects_account_only_records_and_writes_outside_the_inbox() {
        let mut cache = cache();
        let task = json!({ "id": "t1", "projectId": "p1", "title": "Milk", "createdAt": 1, "updatedAt": 1 });
        cache.pull(&json!({
            "cursor": 1,
            "pull": [{ "kind": "tasks", "id": "t1", "data": sealed("tasks", "t1", &task), "seq": 1 }],
        })).expect("pull");
        assert_eq!(cache.take_skipped(), 1);
        assert!(cache.records().is_empty());
        let puts = [Put {
            kind: "tasks".into(),
            id: "t1".into(),
            data: Some(task),
            updated_at: 2,
        }];
        assert!(cache.names_group(&puts));
        assert!(matches!(
            cache.changes(&puts, &mut crate::support::random),
            Err(BridgeError::Refused(_))
        ));
    }

    #[test]
    fn a_conflict_keeps_the_servers_copy() {
        let mut cache = cache();
        let theirs = json!({ "id": "l1", "name": "Theirs", "createdAt": 1, "updatedAt": 2 });
        let puts = vec![Put {
            kind: "labels".into(),
            id: "l1".into(),
            data: Some(json!({ "id": "l1", "name": "Mine" })),
            updated_at: 1,
        }];
        let pushed = cache
            .settle(
                &puts,
                &json!({ "cursor": 5, "accepted": [], "rejected": [{
                    "kind": "labels", "id": "l1", "reason": "conflict",
                    "current": { "data": sealed("labels", "l1", &theirs), "seq": 5, "updatedAt": 2 },
                }], "pull": [], "more": false }),
            )
            .expect("settle");
        assert_eq!(pushed.refused, vec!["labels l1: conflict".to_owned()]);
        assert_eq!(cache.records()[0].data, Some(theirs));
    }

    #[test]
    fn tools_never_write_attachments() {
        let mut random = |bytes: &mut [u8]| bytes.fill(2);
        for access in [Access::Server, Access::EndToEnd] {
            let cache = Cache::sealed(keys(9), vec![], access);
            let put = Put {
                kind: "attachments".into(),
                id: "x".into(),
                data: Some(json!({ "id": "x" })),
                updated_at: 1,
            };
            assert!(cache.changes(&[put], &mut random).is_err());
        }
    }
}
