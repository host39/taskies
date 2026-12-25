//! The account's records, in memory only: what the sync API pulled and what the tools wrote.
//!
//! For an account with end-to-end encryption (`docs/e2ee.md`) the cache holds the data key:
//! pulled envelopes are opened with it, and every write is sealed before it goes out, so
//! plaintext never touches the disk and is never pushed; a pulled record that is not an envelope
//! of the vault's key or one it replaced (or does not open) is left out. A record of a shared
//! list is opened and sealed with the key of the list's group ([`crate::lists`]), and waits until
//! that is open. For an account without a vault, records are kept as pulled, and an envelope is
//! left out, so a tool never writes plaintext next to it.

use std::collections::{BTreeMap, BTreeSet};

use rsauth::vault::{Envelope, Group, Keys, Random, VaultError};
use serde_json::{Value, json};
use taskies_crypto::{Part, Shared};
use taskies_domain::sync::{INBOX_ID, Kind, Parts, join_incoming, list_of, member_view, split};
use taskies_tools::{Put, Record};

use crate::error::{BridgeError, BridgeResult};
use crate::lists::{Lists, Seen};

/// The sync API's limit of changes per request.
pub const BATCH: usize = 500;

struct Entry {
    seq: i64,
    data: Value,
}

/// The account's current key first, which seals every write, then the keys it replaced, which
/// still open records that no device encrypted again yet, and the keys of shared lists.
struct Sealer {
    keys: Vec<Keys>,
    lists: Lists,
}

/// Why a record is left out.
enum Closed {
    /// Its group is not open yet, or not known to be its list's.
    Waits(String),
    Refused(&'static str),
    Invalid,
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

    fn open(&mut self, kind: &str, id: &str, data: &Value) -> Result<Value, Closed> {
        if !taskies_crypto::claims(data) {
            return Err(Closed::Refused("not an envelope"));
        }
        if taskies_crypto::claims_shared(data) {
            return self.open_shared(kind, id, &taskies_crypto::parse_shared(data)?);
        }
        let envelope = taskies_crypto::parse(data)?;
        let opened = self.any(|keys| taskies_crypto::open(keys, kind, id, &envelope))?;
        let parsed = Kind::parse(kind).ok_or(Closed::Refused("unknown kind"))?;
        parsed
            .check_incoming(id, &opened)
            .map_err(|_| Closed::Invalid)?;
        if parsed == Kind::Projects {
            self.lists.set_own(id, None);
        } else if let Some(list) = list_of(parsed, &opened) {
            self.lists.claim(list);
        }
        Ok(opened)
    }

    fn open_shared(&mut self, kind: &str, id: &str, data: &Shared) -> Result<Value, Closed> {
        if data.list == INBOX_ID {
            return Err(Closed::Refused("the Inbox cannot be shared"));
        }
        let Some(keys) = self.lists.key(&data.group, &data.shared.kid) else {
            return Err(Closed::Waits(data.group.clone()));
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
        let group = own.remove("group");
        let mut opened = join_incoming(parsed, id, &data.list, Parts { shared, own })
            .map_err(|_| Closed::Invalid)?;
        if parsed == Kind::Projects
            && let Some(group) = group
        {
            let agreed = (group == data.group.as_str()).then_some(data.group.as_str());
            self.lists.set_own(&data.list, agreed);
        }
        match self.lists.group(&data.list) {
            Some(group) if group == data.group => {
                if parsed == Kind::Projects {
                    opened["inbox"] = Value::Bool(false);
                }
                Ok(opened)
            }
            Some(_) => Err(Closed::Refused("another group")),
            // The list's project may still come.
            None => Err(Closed::Waits(data.group.clone())),
        }
    }

    /// The data to push for a write: under the list's group key when it has one, else under the
    /// account's.
    fn seal(
        &self,
        random: &mut dyn Random,
        kind: &str,
        id: &str,
        data: &Value,
    ) -> BridgeResult<Value> {
        let own = &self.keys[0];
        let parsed = Kind::parse(kind);
        let list = parsed.and_then(|kind| list_of(kind, data));
        let sealed = match (parsed, list, list.and_then(|list| self.lists.seals(list))) {
            (Some(parsed), Some(list), Some((group, keys))) => {
                let keys = keys.ok_or_else(|| {
                    BridgeError::Refused("the key of this shared list cannot be read here".into())
                })?;
                let mut parts = split(parsed, data)
                    .ok_or_else(|| BridgeError::Internal(format!("a tool wrote a bad {kind}")))?;
                if parsed == Kind::Projects {
                    parts.own.insert("group".to_owned(), json!(group));
                }
                let mut part = |keys: &Keys, part: Part, data: &Value| {
                    taskies_crypto::seal_part(keys, random, part, kind, id, data).map_err(internal)
                };
                let shared = part(keys, Part::Shared, &parts.shared)?;
                let private = match self.lists.joined(list) {
                    true => None,
                    false => Some(part(own, Part::Own, &Value::Object(parts.own))?),
                };
                serde_json::to_value(Shared {
                    list: list.to_owned(),
                    group: group.to_owned(),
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

fn internal(error: impl std::fmt::Display) -> BridgeError {
    BridgeError::Internal(error.to_string())
}

pub struct Cache {
    /// `None` for an account without end-to-end encryption.
    sealer: Option<Sealer>,
    /// The highest `seq` seen.
    pub cursor: i64,
    records: BTreeMap<(String, String), Entry>,
    /// Previously verified joined list IDs when the application evicts the underlying rows.
    pinned: BTreeSet<String>,
    /// Lists of other owners. Encrypted accounts use the pinned groups in the sealer instead.
    joined: BTreeSet<String>,
    /// Records left out because they did not open, since the last [`Cache::take_skipped`].
    skipped: usize,
    /// Pulled records of shared lists whose group is not open, and that group.
    waiting: BTreeMap<(String, String), (String, Value)>,
    /// The sharing key this device opened last.
    pub sharing: Option<Seen>,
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
    pub fn sealed(keys: Keys, older: Vec<Keys>) -> Self {
        let keys = std::iter::once(keys).chain(older).collect();
        Self::with(Some(Sealer {
            keys,
            lists: Lists::default(),
        }))
    }

    /// A cache for an account without end-to-end encryption.
    pub fn plain() -> Self {
        Self::with(None)
    }

    fn with(sealer: Option<Sealer>) -> Self {
        Self {
            sealer,
            cursor: 0,
            records: BTreeMap::new(),
            pinned: BTreeSet::new(),
            joined: BTreeSet::new(),
            skipped: 0,
            waiting: BTreeMap::new(),
            sharing: None,
        }
    }

    /// Release record bodies without forgetting the account keys, sharing revision or
    /// previously checked list ownership. The next tool must pull from the beginning.
    pub fn discard_records(&mut self) {
        if let Some(sealer) = &mut self.sealer {
            self.pinned.extend(
                self.records
                    .keys()
                    .filter(|(kind, id)| kind == Kind::Projects.as_str() && sealer.lists.joined(id))
                    .map(|(_, id)| id.clone()),
            );
            sealer.lists.release_groups();
        }
        self.records.clear();
        self.waiting.clear();
        self.joined.clear();
        self.skipped = 0;
        self.cursor = 0;
    }

    /// The account's keys, the current one first; `None` without end-to-end encryption.
    pub fn keys(&self) -> Option<&[Keys]> {
        self.sealer.as_ref().map(|sealer| sealer.keys.as_slice())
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

    /// The groups whose keys the tools' writes need.
    pub fn written(&self, puts: &[Put]) -> BTreeSet<String> {
        let Some(sealer) = &self.sealer else {
            return BTreeSet::new();
        };
        puts.iter()
            .filter_map(|put| list_of(Kind::parse(&put.kind)?, put.data.as_ref()?))
            .filter_map(|list| Some(sealer.lists.seals(list)?.0.to_owned()))
            .collect()
    }

    /// Keeps an open group, and stores the records that waited for it.
    pub fn hold(&mut self, group: Group) {
        let id = group.header().group.clone();
        if let Some(sealer) = &mut self.sealer {
            sealer.lists.hold(group);
        }
        let mut waited: Vec<Value> = self
            .waiting
            .values()
            .filter(|(group, _)| *group == id)
            .map(|(_, item)| item.clone())
            .collect();
        // A project says which group its list has.
        waited.sort_by_key(|item| item["kind"] != Kind::Projects.as_str());
        for item in waited {
            self.store(&item);
        }
    }

    /// The vault's key id, `None` for an account without end-to-end encryption.
    pub fn kid(&self) -> Option<String> {
        self.sealer
            .as_ref()
            .map(|sealer| sealer.keys[0].kid().to_string())
    }

    /// Stores one page of a pull (`pull` of `POST /api/v1/sync`) and the response's cursor.
    /// Returns `more`.
    pub fn pull(&mut self, response: &Value) -> BridgeResult<bool> {
        if let Some(shares) = response["shares"].as_array() {
            if let Some(sealer) = &mut self.sealer {
                let records = &self.records;
                let project = |list: &str| (Kind::Projects.as_str().to_owned(), list.to_owned());
                sealer.lists.set_joined(shares, |list| {
                    self.pinned.contains(list) || records.contains_key(&project(list))
                });
            } else {
                self.joined = shares
                    .iter()
                    .filter(|share| matches!(share["role"].as_str(), Some("editor" | "viewer")))
                    .filter_map(|share| share["id"].as_str().map(str::to_owned))
                    .collect();
            }
        }
        for item in response["pull"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[])
        {
            self.store(item);
        }
        if let Some(cursor) = response["cursor"].as_i64() {
            self.cursor = self.cursor.max(cursor);
        }
        Ok(response["more"].as_bool().unwrap_or(false))
    }

    /// The records for the tools.
    pub fn records(&self) -> Vec<Record> {
        self.records
            .iter()
            .map(|((kind, id), entry)| Record {
                kind: kind.clone(),
                id: id.clone(),
                data: Some(entry.data.clone()),
                joined: kind == Kind::Projects.as_str()
                    && self.sealer.as_ref().map_or_else(
                        || self.joined.contains(id),
                        |sealer| sealer.lists.joined(id),
                    ),
            })
            .collect()
    }

    /// The push items for the tools' writes, with the `seq` the record had when read as `base`;
    /// with a vault, each sealed under its key.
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
                    Some(data) => match &self.sealer {
                        None => data.clone(),
                        Some(sealer) => sealer.seal(random, &put.kind, &put.id, data)?,
                    },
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
                    && self.sealer.as_ref().map_or_else(
                        || self.joined.contains(list),
                        |sealer| sealer.lists.joined(list),
                    )
                {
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
        for accepted in response["accepted"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[])
        {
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
                    let data = self.kept(kind, data);
                    self.records.insert(key, Entry { seq, data });
                }
                None => {
                    self.records.remove(&key);
                }
            }
        }
        for rejected in response["rejected"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[])
        {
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
    fn kept(&self, kind: &str, data: Value) -> Value {
        let theirs = Kind::parse(kind).filter(|kind| {
            list_of(*kind, &data).is_some_and(|list| {
                self.sealer.as_ref().map_or_else(
                    || self.joined.contains(list),
                    |sealer| sealer.lists.joined(list),
                )
            })
        });
        theirs
            .and_then(|kind| member_view(kind, &data))
            .unwrap_or(data)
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
        let opened = match &mut self.sealer {
            Some(sealer) => sealer.open(kind, id, data),
            None if taskies_crypto::claims(data) => {
                Err(Closed::Refused("an envelope without a key"))
            }
            None => parsed
                .check_incoming(id, data)
                .map(|()| data.clone())
                .map_err(|_| Closed::Invalid),
        };
        match opened {
            Ok(data) => {
                let data = self.kept(kind, data);
                self.records.insert(key, Entry { seq, data });
            }
            Err(Closed::Waits(group)) => {
                self.records.remove(&key);
                self.waiting.insert(key, (group, item.clone()));
            }
            Err(Closed::Invalid) => {
                tracing::warn!(kind, list = data["list"].as_str(), "client.records.invalid");
                self.skipped += 1;
            }
            Err(Closed::Refused(why)) => {
                // A plaintext leftover, a record of an unknown key, a damaged record, or an
                // envelope in a plain account: the tools never see it, so they never write
                // plaintext next to it.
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
    use rsauth::vault::{DataKey, Identity, Kid, Seat, Trust};

    use super::*;

    fn keys(byte: u8) -> Keys {
        Keys::new(DataKey::new([byte; 32]), Kid::new([byte; 16]))
    }

    fn cache() -> Cache {
        Cache::sealed(keys(9), vec![keys(8)])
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
        const OWNER: &str = "018f0000-0000-7000-8000-000000000001";
        let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
        let owner = Identity::generate(&mut random, OWNER).expect("identity");
        let seat = Seat {
            account: OWNER.into(),
            key: owner.public(),
            manager: true,
        };
        let id = rsauth::vault::new_id(&mut random);
        let (group, _) = owner
            .create_group(&mut random, &keys(9), &mut Trust::new(), &id, &[seat])
            .expect("group");
        let shared = |kind: &str, record: &str, shared: Value, own: Option<Value>| {
            let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
            let mut part = |keys: &Keys, part, data: &Value| {
                taskies_crypto::seal_part(keys, &mut random, part, kind, record, data)
                    .expect("seal")
            };
            json!(Shared {
                list: "p1".into(),
                group: id.clone(),
                shared: part(group.keys(), Part::Shared, &shared),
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
                             "owner": OWNER, "group": id }],
                "pull": [
                    { "kind": "projects", "id": "p1", "seq": 1,
                      "data": shared("projects", "p1", project.clone(), part(json!({ "group": id }))) },
                    { "kind": "tasks", "id": "t1", "seq": 2,
                      "data": shared("tasks", "t1", task.clone(), part(json!({ "labels": ["l1"] }))) },
                    // The server put a record of the list under another one's id.
                    { "kind": "tasks", "id": "t2", "seq": 2,
                      "data": shared("tasks", "t2", json!({ "id": "t2", "projectId": "p2" }), None) },
                ],
            })
        };

        for own in [true, false] {
            let mut cache = cache();
            cache.pull(&pull(own)).expect("pull");
            assert!(cache.records().is_empty());
            assert_eq!(cache.wanted(), BTreeSet::from([id.clone()]));
            cache.hold(group.clone());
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
            assert_eq!(cache.written(&puts), BTreeSet::from([id.clone()]));
            let changes = cache.changes(&puts, &mut random).expect("changes");
            assert!(!changes[0].to_string().contains("Oat milk"));
            let sent = taskies_crypto::parse_shared(&changes[0]["data"]).expect("shared");
            let view =
                taskies_crypto::open_part(group.keys(), Part::Shared, "tasks", "t1", &sent.shared)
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
        const MEMBER: &str = "018f0000-0000-7000-8000-000000000002";
        let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
        let member = Identity::generate(&mut random, MEMBER).expect("identity");
        let mut create = || {
            let seat = Seat {
                account: MEMBER.into(),
                key: member.public(),
                manager: true,
            };
            let id = rsauth::vault::new_id(&mut random);
            let (group, _) = member
                .create_group(&mut random, &keys(9), &mut Trust::new(), &id, &[seat])
                .expect("group");
            group
        };
        let (right, other) = (create(), create());
        let row = |group: &Group, kind: &str, id: &str, data: Value, seq: i64| {
            let mut random = |bytes: &mut [u8]| getrandom::fill(bytes).expect("random");
            let sealed = Shared {
                list: "p1".into(),
                group: group.header().group.clone(),
                shared: taskies_crypto::seal_part(
                    group.keys(),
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
        let shares = |group: &Group| json!([{ "id": "p1", "role": "editor", "owner": "o", "group": group.header().group }]);

        let mut cache = cache();
        cache
            .pull(&json!({ "cursor": 2, "shares": shares(&right), "pull": [
                row(&right, "projects", "p1", json!({ "id": "p1", "name": "Home", "createdAt": 1, "updatedAt": 1 }), 1),
                row(&right, "tasks", "t1", task("t1"), 2),
            ] }))
            .expect("pull");
        cache.hold(right.clone());
        cache.hold(other.clone());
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
        assert_eq!(
            cache.written(&puts),
            BTreeSet::from([right.header().group.clone()])
        );
    }

    #[test]
    fn a_list_of_the_account_cannot_become_somebody_elses() {
        let mut cache = cache();
        let task = json!({ "id": "t1", "projectId": "p1", "title": "Milk", "createdAt": 1, "updatedAt": 1 });
        cache
            .pull(&json!({
                "cursor": 1,
                "shares": [{ "id": "p1", "role": "editor", "owner": "o", "group": "theirs" }],
                "pull": [{ "kind": "tasks", "id": "t1", "data": sealed("tasks", "t1", &task), "seq": 1 }],
            }))
            .expect("pull");
        let puts = [Put {
            kind: "tasks".into(),
            id: "t1".into(),
            data: Some(task.clone()),
            updated_at: 2,
        }];
        assert!(cache.written(&puts).is_empty());
        let mut random = |bytes: &mut [u8]| bytes.fill(2);
        let changes = cache.changes(&puts, &mut random).expect("changes");
        let envelope = taskies_crypto::parse(&changes[0]["data"]).expect("envelope");
        assert_eq!(
            taskies_crypto::open(&keys(9), "tasks", "t1", &envelope).expect("open"),
            task
        );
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
    fn a_plain_account_keeps_records_as_pulled_and_skips_envelopes() {
        let mut cache = Cache::plain();
        let label = json!({ "id": "l1", "name": "Home", "createdAt": 1, "updatedAt": 1 });
        cache
            .pull(&json!({ "cursor": 4, "pull": [
                { "kind": "labels", "id": "l1", "data": label, "seq": 2 },
                { "kind": "labels", "id": "l2", "data": sealed("labels", "l2", &label), "seq": 3 },
            ] }))
            .expect("pull");
        assert_eq!(cache.kid(), None);
        assert_eq!(cache.take_skipped(), 1);
        let records = cache.records();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].data, Some(label));

        let renamed = json!({ "id": "l1", "name": "House" });
        let puts = vec![Put {
            kind: "labels".into(),
            id: "l1".into(),
            data: Some(renamed.clone()),
            updated_at: 10,
        }];
        let mut random = |bytes: &mut [u8]| bytes.fill(2);
        let changes = cache.changes(&puts, &mut random).expect("changes");
        assert_eq!(changes[0]["data"], renamed);
        assert_eq!(changes[0]["base"], 2);
    }

    #[test]
    fn tools_never_write_attachments() {
        let mut random = |bytes: &mut [u8]| bytes.fill(2);
        for cache in [cache(), Cache::plain()] {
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
