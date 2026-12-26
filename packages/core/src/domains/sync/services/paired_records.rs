//! Open only owner records, with one account key scoped to one audited job. No group
//! key or cleartext record ever crosses the storage boundary of a managed account.

mod deletion;

use std::{collections::BTreeMap, future::Future};

use serde_json::{Value, json};
use taskies_crypto::Keys;
use uuid::Uuid;

use crate::domains::sync::services::sync_service::encrypted_account;
use crate::{
    Change, DomainError, DomainResult, Kind, Record, RecordTransaction, SyncService, Write,
};

const PAGE: usize = 32;
const RECEIPT: &str = "pairedOccurrence";

impl SyncService {
    /// An unavailable slot is normal for an ordinary device deletion. The paired
    /// endpoints, on the other hand, require the job to have received a key.
    pub(super) async fn with_keys<T, F, Fut>(&self, user: Uuid, run: F) -> DomainResult<T>
    where
        T: Send,
        F: FnOnce(Option<Keys>) -> Fut + Send,
        Fut: Future<Output = DomainResult<T>> + Send,
    {
        let Some(vaults) = &self.vaults else {
            return run(None).await;
        };
        let mut operation = Some(run);
        let mut result = None;
        let pending = &mut operation;
        let output = &mut result;
        vaults
            .with_milestones(
                user,
                Box::new(move |keys| {
                    Box::pin(async move {
                        if let Some(run) = pending.take() {
                            *output = Some(run(Some(keys)).await?);
                        }
                        Ok(())
                    })
                }),
            )
            .await?;
        match operation {
            Some(run) => run(None).await,
            None => result.ok_or_else(|| {
                DomainError::internal("paired.job.failed", "Missing operation result")
            }),
        }
    }

    pub(super) async fn paired<T, F, Fut>(
        &self,
        user: Uuid,
        code: &'static str,
        run: F,
    ) -> DomainResult<T>
    where
        T: Send,
        F: FnOnce(PairedTransaction) -> Fut + Send,
        Fut: Future<Output = DomainResult<T>> + Send,
    {
        self.with_keys(user, |keys| async move {
            // Only isolated domain fixtures run without a vault port. A missing
            // account or device-only vault on an installed port is never plaintext.
            if self.vaults.is_some() && keys.is_none() {
                return Err(encrypted_account(code));
            }
            let mut raw = self.records.begin(user).await?;
            if let Some(key) = &keys
                && !raw.lock_managed_vault(&key.kid().to_string()).await?
            {
                return Err(encrypted_account(code));
            }
            run(PairedTransaction { raw, keys, code }).await
        })
        .await
    }
}

fn decode(
    keys: Option<&Keys>,
    kind: &str,
    id: &str,
    data: &Value,
    code: &'static str,
) -> DomainResult<Value> {
    let opened = match keys {
        Some(keys) => taskies_crypto::parse(data)
            .and_then(|envelope| taskies_crypto::open(keys, kind, id, &envelope))
            .map_err(|_| encrypted_account(code))?,
        None if !taskies_crypto::claims(data) => data.clone(),
        None => return Err(encrypted_account(code)),
    };
    if let Some(record) = Kind::parse(kind) {
        record
            .check_incoming(id, &opened)
            .map_err(|_| encrypted_account(code))?;
    }
    Ok(opened)
}

fn encode(
    keys: Option<&Keys>,
    kind: &str,
    id: &str,
    data: &Value,
    code: &'static str,
) -> DomainResult<Value> {
    let Some(keys) = keys else {
        return Ok(data.clone());
    };
    let envelope = taskies_crypto::seal(keys, &mut taskies_crypto::OsRandom, kind, id, data)
        .map_err(|_| encrypted_account(code))?;
    Ok(json!(envelope))
}

/// A shared task can only have a parent in its own list. Direct selection of
/// shared rows fails in decode, and unrelated group lists stay out of scans.
async fn scan(
    tx: &mut dyn RecordTransaction,
    keys: Option<&Keys>,
    kind: Kind,
    code: &'static str,
    mut visit: impl FnMut(&Record, &Value) -> bool + Send,
) -> DomainResult<()> {
    let mut after = 0;
    loop {
        let rows = tx.owned_page(kind, after, PAGE).await?;
        for row in &rows {
            after = row.seq;
            if let Some(data) = &row.data {
                if taskies_crypto::claims_shared(data) {
                    continue;
                }
                let opened = decode(keys, kind.as_str(), &row.id, data, code)?;
                if !visit(row, &opened) {
                    return Ok(());
                }
            }
        }
        if rows.len() < PAGE {
            return Ok(());
        }
    }
}

pub(super) struct PairedTransaction {
    raw: Box<dyn RecordTransaction>,
    keys: Option<Keys>,
    code: &'static str,
}

impl PairedTransaction {
    pub(super) async fn stored(&mut self, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>> {
        self.raw.lock(keys).await
    }

    pub(super) fn open(&self, row: &mut Record) -> DomainResult<()> {
        if let Some(data) = &row.data {
            row.data = Some(decode(
                self.keys.as_ref(),
                row.kind.as_str(),
                &row.id,
                data,
                self.code,
            )?);
        }
        Ok(())
    }

    pub(super) async fn lock(&mut self, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>> {
        let mut rows = self.stored(keys).await?;
        for row in &mut rows {
            self.open(row)?;
        }
        Ok(rows)
    }

    pub(super) async fn has_task_children(&mut self, id: &str) -> DomainResult<bool> {
        let mut found = false;
        scan(
            self.raw.as_mut(),
            self.keys.as_ref(),
            Kind::Tasks,
            self.code,
            |_, data| {
                found = data.get("parentId").and_then(Value::as_str) == Some(id);
                !found
            },
        )
        .await?;
        Ok(found)
    }

    pub(super) async fn paired_time(
        &mut self,
        id: &str,
        limit: usize,
    ) -> DomainResult<(i64, Vec<Record>)> {
        let generation = self.raw.generation().await?;
        let mut rows = Vec::new();
        scan(
            self.raw.as_mut(),
            self.keys.as_ref(),
            Kind::TimeEntries,
            self.code,
            |row, data| {
                if data.get("taskId").and_then(Value::as_str) == Some(id) {
                    rows.push(Record {
                        data: Some(data.clone()),
                        ..row.clone()
                    });
                }
                rows.len() < limit
            },
        )
        .await?;
        rows.sort_by(|first, second| first.id.cmp(&second.id));
        Ok((generation, rows))
    }

    /// A device can re-encrypt task records after rotation. Server-only metadata
    /// can still use an earlier key from the same vault's verified history.
    async fn open_metadata(&mut self, kind: &str, id: &str, data: &Value) -> DomainResult<Value> {
        let Some(keys) = &self.keys else {
            return decode(None, kind, id, data, self.code);
        };
        let unavailable = |_| encrypted_account(self.code);
        let envelope = taskies_crypto::parse(data).map_err(unavailable)?;
        if envelope.kid == keys.kid().to_string() {
            return taskies_crypto::open(keys, kind, id, &envelope).map_err(unavailable);
        }

        let history = self.raw.retired_keys().await?;
        let previous = taskies_crypto::older(keys, &history)
            .into_iter()
            .find(|key| key.kid().to_string() == envelope.kid)
            .ok_or_else(|| encrypted_account(self.code))?;
        taskies_crypto::open(&previous, kind, id, &envelope).map_err(unavailable)
    }

    /// Client snapshots can omit or invent occurrenceReceipt. Only trust the
    /// server copy written with the accepted occurrence in the same transaction.
    pub(super) async fn occurrence_task(&mut self, id: &str) -> DomainResult<Record> {
        let mut row = self
            .lock(&[(Kind::Tasks, id.to_owned())])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| DomainError::not_found("Task", id))?;
        if self.keys.is_some()
            && let Some(Value::Object(task)) = &mut row.data
        {
            task.remove("occurrenceReceipt");
            if let Some(receipt) = self.raw.paired_receipts(&[id.to_owned()]).await?.get(id) {
                let opened = self.open_metadata(RECEIPT, id, receipt).await?;
                task.insert("occurrenceReceipt".to_owned(), opened);
            }
        }
        Ok(row)
    }

    pub(super) async fn write_occurrence(
        &mut self,
        write: Write,
        receipt: &Value,
    ) -> DomainResult<Vec<i64>> {
        let sealed = encode(self.keys.as_ref(), RECEIPT, &write.id, receipt, self.code)?;
        let metadata = BTreeMap::from([(write.id.clone(), sealed)]);
        self.store(&[write], &metadata).await
    }

    pub(super) async fn write(&mut self, writes: &[Write]) -> DomainResult<Vec<i64>> {
        self.store(writes, &BTreeMap::new()).await
    }

    async fn store(
        &mut self,
        writes: &[Write],
        metadata: &BTreeMap<String, Value>,
    ) -> DomainResult<Vec<i64>> {
        let mut sealed = writes.to_vec();
        for row in &mut sealed {
            if let Some(data) = &row.data
                && self.keys.is_some()
            {
                row.kind
                    .check_incoming(&row.id, data)
                    .map_err(DomainError::validation)?;
                let change = Change {
                    kind: row.kind.as_str().to_owned(),
                    id: row.id.clone(),
                    data: Some(encode(
                        self.keys.as_ref(),
                        row.kind.as_str(),
                        &row.id,
                        data,
                        self.code,
                    )?),
                    updated_at: row.updated_at,
                    base: None,
                    source_list: None,
                };
                change.check().map_err(DomainError::validation)?;
                row.data = change.data;
            }
        }
        self.raw.write_paired(&sealed, metadata).await
    }

    pub(super) async fn commit(self) -> DomainResult<()> {
        self.raw.commit().await
    }
}
