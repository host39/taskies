//! The account's records, in memory only: what the sync API pulled and what the tools wrote.
//!
//! For an account with end-to-end encryption (`docs/e2ee.md`) the cache holds the data key:
//! pulled envelopes are opened with it, and every write is sealed before it goes out, so
//! plaintext never touches the disk and is never pushed; a pulled record that is not an envelope
//! of the vault's key or one it replaced (or does not open) is left out. For an account without one, records are
//! kept as pulled, and an envelope is left out, so a tool never writes plaintext next to it.

use std::collections::BTreeMap;

use rsauth::vault::{Envelope, Keys, Random, VaultError};
use serde_json::{Value, json};
use taskies_tools::{Put, Record};

use crate::error::{BridgeError, BridgeResult};

/// The sync API's limit of changes per request.
pub const BATCH: usize = 500;

struct Entry {
    seq: i64,
    data: Value,
}

/// The account's current key, which seals every write, and the keys it replaced, which still
/// open records that no device encrypted again yet.
struct Sealer {
    keys: Keys,
    older: Vec<Keys>,
}

impl Sealer {
    fn open(&self, kind: &str, id: &str, envelope: &Envelope) -> Result<Value, VaultError> {
        std::iter::once(&self.keys)
            .chain(&self.older)
            .map(|keys| taskies_crypto::open(keys, kind, id, envelope))
            .find(|opened| !matches!(opened, Err(VaultError::OtherKey)))
            .unwrap_or(Err(VaultError::OtherKey))
    }
}

pub struct Cache {
    /// `None` for an account without end-to-end encryption.
    sealer: Option<Sealer>,
    /// The highest `seq` seen.
    pub cursor: i64,
    records: BTreeMap<(String, String), Entry>,
    /// Records left out because they did not open, since the last [`Cache::take_skipped`].
    skipped: usize,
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
        Self::with(Some(Sealer { keys, older }))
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
            skipped: 0,
        }
    }

    /// The vault's key id, `None` for an account without end-to-end encryption.
    pub fn kid(&self) -> Option<String> {
        self.sealer
            .as_ref()
            .map(|sealer| sealer.keys.kid().to_string())
    }

    /// Stores one page of a pull (`pull` of `POST /api/v1/sync`) and the response's cursor.
    /// Returns `more`.
    pub fn pull(&mut self, response: &Value) -> BridgeResult<bool> {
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
                        Some(sealer) => {
                            let envelope = taskies_crypto::seal(
                                &sealer.keys,
                                random,
                                &put.kind,
                                &put.id,
                                data,
                            )
                            .map_err(|error| BridgeError::Internal(error.to_string()))?;
                            serde_json::to_value(envelope)
                                .map_err(|error| BridgeError::Internal(error.to_string()))?
                        }
                    },
                };
                let base = self
                    .records
                    .get(&(put.kind.clone(), put.id.clone()))
                    .map(|entry| entry.seq);
                Ok(json!({
                    "kind": put.kind,
                    "id": put.id,
                    "data": data,
                    "updatedAt": put.updated_at,
                    "base": base,
                }))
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

    fn store(&mut self, item: &Value) {
        let (Some(kind), Some(id)) = (item["kind"].as_str(), item["id"].as_str()) else {
            return;
        };
        // The cursor moves with the response's `cursor` only: a refused write's copy can carry
        // a `seq` above records this device has not pulled yet.
        let seq = item["seq"].as_i64().unwrap_or(0);
        let key = (kind.to_owned(), id.to_owned());
        let data = &item["data"];
        if data.is_null() {
            self.records.remove(&key);
            return;
        }
        let opened = match (&self.sealer, taskies_crypto::claims(data)) {
            (None, false) => Ok(data.clone()),
            (None, true) => Err("an envelope without a key"),
            (Some(_), false) => Err("not an envelope"),
            (Some(sealer), true) => taskies_crypto::parse(data)
                .and_then(|envelope| sealer.open(kind, id, &envelope))
                .map_err(|_| "does not open"),
        };
        match opened {
            Ok(data) => {
                self.records.insert(key, Entry { seq, data });
            }
            Err(why) => {
                // A plaintext leftover, a record of an unknown key, a damaged record, or an
                // envelope in a plain account: the tools never see it, so they never write
                // plaintext next to it.
                tracing::warn!(kind, why, "mcp.records.skipped");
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
    use rsauth::vault::{DataKey, Kid};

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
        let label = json!({ "id": "l1", "name": "Home" });
        let more = cache
            .pull(&json!({
                "cursor": 9,
                "more": true,
                "pull": [
                    { "kind": "labels", "id": "l1", "data": sealed("labels", "l1", &label), "seq": 3 },
                    { "kind": "labels", "id": "l2", "data": { "id": "l2", "name": "Plain" }, "seq": 4 },
                    { "kind": "labels", "id": "l3", "data": sealed("labels", "l1", &label), "seq": 5 },
                    { "kind": "labels", "id": "l4", "data": sealed_with(8, "labels", "l4", &label), "seq": 6 },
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
        assert_eq!(records[1].data, Some(label));
        // The plaintext record, the one moved from another id, and the one of an unknown key.
        assert_eq!(cache.take_skipped(), 3);
    }

    #[test]
    fn writes_are_sealed_with_their_base() {
        let mut cache = cache();
        let label = json!({ "id": "l1", "name": "Home" });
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
    fn a_conflict_keeps_the_servers_copy() {
        let mut cache = cache();
        let theirs = json!({ "id": "l1", "name": "Theirs" });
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
        let label = json!({ "id": "l1", "name": "Home" });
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
