use rsauth::vault::{
    RecordCheckpointApproval, RecordSnapshot, SnapshotRecord, SnapshotScope, VaultError,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use taskies_crypto::Shared;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

use crate::ring::ListKeys;
use crate::vault::{Cached, cached};
use crate::{read, system, thrown, write};

#[derive(Deserialize)]
struct Scope {
    group: String,
    feed: String,
    boundary: String,
}

impl Scope {
    fn for_account<'a>(&'a self, account: &'a str) -> SnapshotScope<'a> {
        SnapshotScope {
            account,
            group: &self.group,
            feed: &self.feed,
            boundary: &self.boundary,
        }
    }
}

#[derive(Deserialize)]
struct Saved {
    boundary: String,
    sealed: String,
}

#[derive(Deserialize, Serialize)]
struct Approved {
    sealed: String,
    approval: RecordCheckpointApproval,
}

#[derive(Serialize)]
struct VerifiedRepair {
    keys: Vec<Cached>,
    sealed: String,
}

#[derive(Deserialize)]
struct InventoryRow {
    kind: String,
    id: String,
    version: String,
    data: Value,
}

struct Row {
    kind: String,
    id: String,
    version: String,
    data: Shared,
}

impl Row {
    fn record(&self) -> SnapshotRecord<'_> {
        SnapshotRecord {
            group: &self.data.group,
            kind: &self.kind,
            id: &self.id,
            version: &self.version,
            envelope: &self.data.shared,
        }
    }
}

fn inventory(value: JsValue) -> Result<Vec<Row>, JsValue> {
    read::<Vec<InventoryRow>>(value)?
        .into_iter()
        .map(|row| {
            let data = taskies_crypto::parse_shared(&row.data).map_err(thrown)?;
            if data.own.is_some() {
                return Err(thrown(VaultError::Restored));
            }
            Ok(Row {
                kind: row.kind,
                id: row.id,
                version: row.version,
                data,
            })
        })
        .collect()
}

#[wasm_bindgen]
impl ListKeys {
    #[wasm_bindgen(js_name = saveRecordSnapshot)]
    pub fn save_record_snapshot(
        &self,
        scope: JsValue,
        previous: JsValue,
        records: JsValue,
    ) -> Result<String, JsValue> {
        let scope = read::<Scope>(scope)?;
        let scope = scope.for_account(self.owner.identity.account());
        let previous = read::<Option<Saved>>(previous)?
            .map(|saved| {
                self.open_snapshot(
                    SnapshotScope {
                        boundary: &saved.boundary,
                        ..scope
                    },
                    &saved.sealed,
                )
            })
            .transpose()?;
        let rows = inventory(records)?;
        self.ring
            .record_snapshot(scope, previous.as_ref(), rows.iter().map(Row::record))
            .and_then(|snapshot| snapshot.seal(&mut system, &self.owner.keys))
            .map_err(thrown)
    }

    #[wasm_bindgen(js_name = verifyRecordRepair)]
    pub fn verify_record_repair(
        &self,
        scope: JsValue,
        sealed: &str,
        records: JsValue,
    ) -> Result<JsValue, JsValue> {
        let scope = read::<Scope>(scope)?;
        let snapshot =
            self.open_snapshot(scope.for_account(self.owner.identity.account()), sealed)?;
        write(&self.repair_keys(&snapshot, records)?)
    }

    #[wasm_bindgen(js_name = approveRecordCheckpoint)]
    pub fn approve_record_checkpoint(
        &self,
        scope: JsValue,
        sealed: &str,
    ) -> Result<JsValue, JsValue> {
        let scope = read::<Scope>(scope)?;
        let snapshot =
            self.open_snapshot(scope.for_account(self.owner.identity.account()), sealed)?;
        let (checkpoint, approval) = snapshot
            .approve_checkpoint(&self.ring, self.owner.caller(), &self.trust, &mut system)
            .map_err(thrown)?;
        write(&Approved {
            sealed: checkpoint.sealed,
            approval,
        })
    }

    #[wasm_bindgen(js_name = verifyApprovedRecordCheckpoint)]
    pub fn verify_approved_record_checkpoint(
        &self,
        scope: JsValue,
        checkpoint: JsValue,
        records: JsValue,
    ) -> Result<JsValue, JsValue> {
        let scope = read::<Scope>(scope)?;
        let Approved { sealed, approval } = read(checkpoint)?;
        let snapshot = self
            .ring
            .open_approved_record_checkpoint(
                scope.for_account(self.owner.identity.account()),
                &self.trust,
                &approval,
                Some(&sealed),
            )
            .map_err(thrown)?;
        let keys = self.repair_keys(&snapshot, records)?;
        let sealed = snapshot
            .seal(&mut system, &self.owner.keys)
            .map_err(thrown)?;
        write(&VerifiedRepair { keys, sealed })
    }
}

impl ListKeys {
    fn repair_keys(
        &self,
        snapshot: &RecordSnapshot,
        records: JsValue,
    ) -> Result<Vec<Cached>, JsValue> {
        let mut repair = snapshot.repair(&self.ring).map_err(thrown)?;
        let keys = inventory(records)?
            .iter()
            .map(|row| cached(&repair.accept(row.record()).map_err(thrown)?))
            .collect::<Result<Vec<_>, _>>()?;
        if !repair.finish().map_err(thrown)? {
            return Err(thrown(VaultError::Restored));
        }
        Ok(keys)
    }

    fn open_snapshot(
        &self,
        scope: SnapshotScope<'_>,
        sealed: &str,
    ) -> Result<RecordSnapshot, JsValue> {
        self.ring
            .open_record_snapshot(&self.owner.keys, scope, Some(sealed))
            .map_err(thrown)
    }
}
