//! A tombstone can prove a former link without retaining the deleted task.
//! Keep only its Milestones references and optional parent, sealed under a
//! distinct kind so a task envelope is never accepted as a proof or vice versa.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use taskies_crypto::Keys;
use taskies_domain::model::{Link, LinkApp};

use crate::domains::sync::services::paired_records::{PairedTransaction, decode, encode, scan};
use crate::domains::sync::services::sync_service::encrypted_account;
use crate::{DomainError, DomainResult, Kind, Record, RecordTransaction, SyncService, Write};

const PROOF: &str = "pairedDeletion";
const DELETE: &str = "PAIRED_DELETE_UNAVAILABLE";

impl SyncService {
    /// The batch is already admitted and judged. A closed vault, unreadable
    /// record or uncertain ancestry must never authorize a remote deletion.
    pub(in crate::domains::sync::services) async fn deletion_proofs(
        &self,
        tx: &mut dyn RecordTransaction,
        keys: Option<&Keys>,
        stored: &HashMap<(Kind, String), Record>,
        writes: &[Write],
    ) -> DomainResult<BTreeMap<String, Value>> {
        let deleted: HashSet<_> = writes
            .iter()
            .filter(|w| w.kind == Kind::Tasks && w.data.is_none())
            .map(|w| w.id.as_str())
            .collect();
        if deleted.is_empty() || (keys.is_none() && self.vaults.is_some()) {
            return Ok(BTreeMap::new());
        }
        if let Some(keys) = keys
            && !tx.lock_managed_vault(&keys.kid().to_string()).await?
        {
            return Ok(BTreeMap::new());
        }
        let mut candidates = BTreeMap::new();
        for row in stored
            .values()
            .filter(|row| row.kind == Kind::Tasks && deleted.contains(row.id.as_str()))
        {
            let Some(data) = row.data.as_ref() else {
                continue;
            };
            let Ok(task) = decode(keys, "tasks", &row.id, data, DELETE) else {
                continue;
            };
            if let Some(proof) = Proof::from_task(&task)
                && !proof
                    .parent_id
                    .as_deref()
                    .is_some_and(|id| deleted.contains(id))
            {
                candidates.insert(row.id.clone(), proof);
            }
        }
        if candidates.is_empty() {
            return Ok(BTreeMap::new());
        }
        let mut parents: HashSet<_> = candidates
            .values()
            .filter_map(|proof| proof.parent_id.clone())
            .collect();
        let scanned = scan(tx, keys, Kind::Tasks, DELETE, |row, data| {
            parents.remove(&row.id);
            if let Some(parent) = data.get("parentId").and_then(Value::as_str) {
                candidates.remove(parent);
            }
            !candidates.is_empty()
        })
        .await;
        if let Err(error) = scanned {
            return match error {
                DomainError::BusinessRule { .. } => Ok(BTreeMap::new()),
                _ => Err(error),
            };
        }
        // A newly attached child in this same batch is not in the snapshot yet.
        for write in writes.iter().filter(|w| w.kind == Kind::Tasks) {
            if let Some(data) = &write.data {
                if taskies_crypto::claims_shared(data) {
                    continue;
                }
                let Ok(task) = decode(keys, "tasks", &write.id, data, DELETE) else {
                    return Ok(BTreeMap::new());
                };
                if let Some(parent) = task.get("parentId").and_then(Value::as_str) {
                    candidates.remove(parent);
                }
            }
        }
        candidates
            .into_iter()
            .filter(|(_, proof)| {
                !proof
                    .parent_id
                    .as_ref()
                    .is_some_and(|id| parents.contains(id))
            })
            .map(|(id, proof)| Ok((id.clone(), encode(keys, PROOF, &id, &json!(proof), DELETE)?)))
            .collect()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Proof {
    links: Vec<Link>,
    parent_id: Option<String>,
}

impl Proof {
    fn from_task(task: &Value) -> Option<Self> {
        let mut links: Vec<Link> = serde_json::from_value(task.get("links")?.clone()).ok()?;
        if links.iter().any(|link| link.app == LinkApp::Habits) {
            return None;
        }
        links.retain(|link| link.app == LinkApp::Milestones);
        let parent_id =
            serde_json::from_value(task.get("parentId").cloned().unwrap_or_default()).ok()?;
        (!links.is_empty()).then_some(Self { links, parent_id })
    }
}

impl PairedTransaction {
    pub(in crate::domains::sync::services) async fn proved(
        &mut self,
        id: &str,
        reference: &Link,
    ) -> DomainResult<bool> {
        let Some(data) = self.raw.paired_proof(id).await? else {
            return Ok(false);
        };
        let opened = self.open_metadata(PROOF, id, &data).await?;
        let proof: Proof =
            serde_json::from_value(opened).map_err(|_| encrypted_account(self.code))?;
        Ok(proof.links.contains(reference) && self.parent_live(proof.parent_id).await?)
    }

    async fn parent_live(&mut self, parent: Option<String>) -> DomainResult<bool> {
        let Some(parent) = parent else {
            return Ok(true);
        };
        Ok(self
            .lock(&[(Kind::Tasks, parent)])
            .await?
            .iter()
            .any(|row| row.data.is_some()))
    }

    pub(in crate::domains::sync::services) async fn delete(
        &mut self,
        id: String,
        data: &Value,
        updated_at: i64,
    ) -> DomainResult<i64> {
        let proof = Proof::from_task(data).ok_or_else(|| encrypted_account(self.code))?;
        if !self.parent_live(proof.parent_id.clone()).await? {
            return Err(encrypted_account(self.code));
        }
        let sealed = encode(self.keys.as_ref(), PROOF, &id, &json!(proof), self.code)?;
        let proofs = BTreeMap::from([(id.clone(), sealed)]);
        let write = Write {
            kind: Kind::Tasks,
            id,
            data: None,
            updated_at,
        };
        self.raw
            .write_paired(&[write], &proofs)
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                DomainError::internal("task.deletion.write.failed", "Missing task sequence")
            })
    }
}
