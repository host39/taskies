//! A tombstone can prove a former link without retaining the deleted task.
//! Keep only its Milestones references and optional parent, sealed under a
//! distinct kind so a task envelope is never accepted as a proof or vice versa.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use taskies_crypto::VaultStatus;
use taskies_domain::model::{Link, LinkApp};
use taskies_domain::sync;

use crate::domains::sharing::list_of;
use crate::domains::sync::repositories::OpenAccount;
use crate::domains::sync::services::paired_records::{
    PairedTransaction, decode_record, encode, scan, still_private,
};
use crate::domains::sync::services::sync_service::encrypted_account;
use crate::{DomainError, DomainResult, Kind, Record, RecordTransaction, SyncService, Write};

const PROOF: &str = "pairedDeletion";
const DELETE: &str = "PAIRED_DELETE_UNAVAILABLE";

impl SyncService {
    pub(in crate::domains::sync::services) async fn proof_parent(
        &self,
        user: uuid::Uuid,
        id: &str,
    ) -> DomainResult<Option<String>> {
        if self
            .records
            .find(user, Kind::Tasks, id)
            .await?
            .is_none_or(|row| row.data.is_some())
        {
            return Ok(None);
        }
        // A tombstone has no list metadata. Authenticate its parent before the final job
        // so the job can hold the parent's list key without borrowing another connection.
        self.with_keys(user, &[], |account| async move {
            if self.vaults.is_some() && account.is_none() {
                return Ok(None);
            }
            let mut raw = self.records.begin(user).await?;
            if let Some(account) = &account
                && !raw
                    .lock_managed_vault(&account.keys.kid().to_string())
                    .await?
            {
                return Ok(None);
            }
            let mut tx = PairedTransaction::new(raw, account, DELETE);
            let proof = tx.deletion_proof(id).await?;
            tx.commit().await?;
            Ok(proof.and_then(|proof| proof.parent_id))
        })
        .await
    }

    /// The batch is already admitted and judged. A closed vault, unreadable
    /// record or uncertain ancestry must never authorize a remote deletion.
    pub(in crate::domains::sync::services) async fn deletion_proofs(
        &self,
        tx: &mut dyn RecordTransaction,
        account: Option<&OpenAccount>,
        groups: &HashMap<String, VaultStatus>,
        stored: &HashMap<(Kind, String), Record>,
        writes: &[Write],
    ) -> DomainResult<BTreeMap<String, Value>> {
        let deleted: HashSet<_> = writes
            .iter()
            .filter(|w| w.kind == Kind::Tasks && w.data.is_none())
            .map(|w| w.id.as_str())
            .collect();
        if deleted.is_empty() || (account.is_none() && self.vaults.is_some()) {
            return Ok(BTreeMap::new());
        }
        let keys = account.map(|account| &account.keys);
        if let Some(keys) = keys
            && !tx.lock_managed_vault(&keys.kid().to_string()).await?
        {
            return Ok(BTreeMap::new());
        }
        if account.is_some_and(|account| {
            account.ring.groups().any(|(id, group)| {
                !groups
                    .get(id)
                    .is_some_and(|state| still_private(group, state))
            })
        }) {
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
            let Ok(task) = decode_record(account, Kind::Tasks, &row.id, data, DELETE) else {
                continue;
            };
            if let Some(proof) = Proof::from_task(&task)
                && !proof
                    .parent_id
                    .as_deref()
                    .is_some_and(|id| deleted.contains(id))
            {
                let project = sync::list_of(Kind::Tasks, &task).map(str::to_owned);
                candidates.insert(row.id.clone(), Candidate { proof, project });
            }
        }
        checked_proofs(tx, account, candidates, writes)
            .await?
            .into_iter()
            .map(|(id, candidate)| {
                let sealed = encode(keys, PROOF, &id, &json!(candidate.proof), DELETE)?;
                Ok((id, sealed))
            })
            .collect()
    }
}

struct Candidate {
    proof: Proof,
    project: Option<String>,
}

fn exclude_parent(candidates: &mut BTreeMap<String, Candidate>, child: &Value) {
    if let Some(parent) = child.get("parentId").and_then(Value::as_str)
        && candidates.get(parent).is_some_and(|candidate| {
            candidate.project.as_deref() == sync::list_of(Kind::Tasks, child)
        })
    {
        candidates.remove(parent);
    }
}

async fn checked_proofs(
    tx: &mut dyn RecordTransaction,
    account: Option<&OpenAccount>,
    mut candidates: BTreeMap<String, Candidate>,
    writes: &[Write],
) -> DomainResult<BTreeMap<String, Candidate>> {
    let parents: HashSet<_> = candidates
        .values()
        .filter_map(|candidate| {
            Some((
                candidate.proof.parent_id.clone()?,
                candidate.project.clone(),
            ))
        })
        .collect();
    let projects: BTreeSet<_> = candidates
        .values()
        .filter_map(|candidate| candidate.project.clone())
        .collect();
    let mut seen = HashSet::new();
    // An unfinished conversion can leave children in either storage form.
    for list in projects
        .iter()
        .map(|project| Some(project.as_str()))
        .chain([None])
    {
        if candidates.is_empty() {
            return Ok(candidates);
        }
        let scanned = scan(tx, account, Kind::Tasks, list, DELETE, |row, data| {
            let parent = (
                row.id.clone(),
                sync::list_of(Kind::Tasks, data).map(str::to_owned),
            );
            if parents.contains(&parent) {
                seen.insert(parent);
            }
            exclude_parent(&mut candidates, data);
            !candidates.is_empty()
        })
        .await;
        match scanned {
            Ok(_) => {}
            Err(DomainError::BusinessRule { .. }) => exclude_unreadable(&mut candidates, list),
            Err(error) => return Err(error),
        }
    }
    for write in writes.iter().filter(|write| write.kind == Kind::Tasks) {
        let Some(data) = write.data.as_ref() else {
            continue;
        };
        let list = list_of(Kind::Tasks, data);
        if list.is_some_and(|list| !projects.contains(list)) {
            continue;
        }
        match decode_record(account, Kind::Tasks, &write.id, data, DELETE) {
            Ok(task) => exclude_parent(&mut candidates, &task),
            Err(_) => exclude_unreadable(&mut candidates, list),
        }
    }
    candidates.retain(|_, candidate| {
        candidate
            .proof
            .parent_id
            .as_ref()
            .is_none_or(|id| seen.contains(&(id.clone(), candidate.project.clone())))
    });
    Ok(candidates)
}

fn exclude_unreadable(candidates: &mut BTreeMap<String, Candidate>, list: Option<&str>) {
    candidates
        .retain(|_, candidate| list.is_some_and(|list| candidate.project.as_deref() != Some(list)));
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
        let Some(proof) = self.deletion_proof(id).await? else {
            return Ok(false);
        };
        Ok(proof.links.contains(reference) && self.parent_live(proof.parent_id).await?)
    }

    async fn deletion_proof(&mut self, id: &str) -> DomainResult<Option<Proof>> {
        let Some(data) = self.raw.paired_proof(id).await? else {
            return Ok(None);
        };
        let opened = self.open_metadata(PROOF, id, &data).await?;
        serde_json::from_value(opened)
            .map(Some)
            .map_err(|_| encrypted_account(self.code))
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
        let sealed = encode(self.account_key(), PROOF, &id, &json!(proof), self.code)?;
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
