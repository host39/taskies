//! Open account records and private lists within one authorized Milestones job.

mod deletion;

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
};

use serde_json::{Map, Value, json};
use taskies_crypto::{HeldGroup, Keys, OsRandom, Part, Shared, VaultStatus};
use taskies_domain::sync::{self, Parts};
use uuid::Uuid;

use crate::domains::sharing::{group_of, list_of};
use crate::domains::sync::repositories::{JobRecords, OpenAccount, SharedTransaction};
use crate::domains::sync::services::sync_service::encrypted_account;
use crate::{
    Change, DomainError, DomainResult, Kind, Record, RecordTransaction, SyncService, Write,
};

const PAGE: usize = 32;
const RECEIPT: &str = "pairedOccurrence";

impl SyncService {
    /// An unavailable slot is normal for an ordinary device deletion. The paired
    /// endpoints, on the other hand, require the job to have received a key.
    pub(super) async fn with_keys<T, F, Fut>(
        &self,
        user: Uuid,
        groups: &[String],
        shared_groups: Option<&[String]>,
        run: F,
    ) -> DomainResult<T>
    where
        T: Send,
        F: FnOnce(Option<(OpenAccount, SharedTransaction)>) -> Fut + Send,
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
                groups,
                JobRecords {
                    repository: self.records.as_ref(),
                    groups: shared_groups.unwrap_or_default(),
                    shared: shared_groups.is_some(),
                },
                Box::new(move |account, transaction| {
                    Box::pin(async move {
                        if let Some(run) = pending.take() {
                            *output = Some(run(Some((account, transaction))).await?);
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
        targets: &[(Kind, String)],
        code: &'static str,
        run: F,
    ) -> DomainResult<T>
    where
        T: Send,
        F: FnOnce(PairedTransaction) -> Fut + Send,
        Fut: Future<Output = DomainResult<T>> + Send,
    {
        let mut operation = Some(run);
        for _ in 0..3 {
            let groups = self.records.groups(user, targets).await?;
            let named = groups.as_slice();
            let pending = &mut operation;
            let result = self
                .with_keys(user, named, None, |job| async move {
                    let (account, raw) = match job {
                        Some((account, (raw, held))) => {
                            if account.ring.groups().any(|(id, group)| {
                                !held
                                    .get(id)
                                    .is_some_and(|state| still_private(group, state))
                            }) {
                                return Ok(None);
                            }
                            (Some(account), raw)
                        }
                        None if self.vaults.is_some() => return Ok(None),
                        None => (None, self.records.begin(user).await?),
                    };
                    let run = pending.take().ok_or_else(|| {
                        DomainError::internal("paired.job.failed", "Missing operation")
                    })?;
                    run(PairedTransaction::new(raw, account, code))
                        .await
                        .map(Some)
                })
                .await?;
            if let Some(result) = result {
                return Ok(result);
            }
        }
        Err(encrypted_account(code))
    }
}

fn still_private(group: &HeldGroup, current: &VaultStatus) -> bool {
    // The first share can keep the key, but only a private list has epoch zero.
    group.header().is_none()
        && current.epoch == 0
        && current.kid.as_str() == group.keys().kid().to_string()
}

fn decode_record(
    account: Option<&OpenAccount>,
    kind: Kind,
    id: &str,
    data: &Value,
    code: &'static str,
) -> DomainResult<Value> {
    if !taskies_crypto::claims_shared(data) {
        return decode(
            account.map(|account| &account.keys),
            kind.as_str(),
            id,
            data,
            code,
        );
    }
    let refusal = || encrypted_account(code);
    let account = account.ok_or_else(refusal)?;
    let record = taskies_crypto::parse_shared(data).map_err(|_| refusal())?;
    let group = account
        .ring
        .group(&record.group)
        .filter(|group| group.header().is_none())
        .ok_or_else(refusal)?;
    let keys = group.key(&record.shared.kid).map_err(|_| refusal())?;
    let shared = taskies_crypto::open_part(&keys, Part::Shared, kind.as_str(), id, &record.shared)
        .map_err(|_| refusal())?;
    let mut own = match &record.own {
        Some(envelope) => {
            let Value::Object(fields) =
                taskies_crypto::open_part(&account.keys, Part::Own, kind.as_str(), id, envelope)
                    .map_err(|_| refusal())?
            else {
                return Err(refusal());
            };
            fields
        }
        None => Map::new(),
    };
    let binding = own.remove("group");
    if kind == Kind::Projects
        && binding.as_ref().and_then(Value::as_str) != Some(record.group.as_str())
    {
        return Err(refusal());
    }
    sync::join_incoming(kind, id, &record.list, Parts { shared, own }).map_err(|_| refusal())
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
    let envelope = taskies_crypto::seal(keys, &mut OsRandom, kind, id, data)
        .map_err(|_| encrypted_account(code))?;
    Ok(json!(envelope))
}

async fn scan(
    tx: &mut dyn RecordTransaction,
    account: Option<&OpenAccount>,
    kind: Kind,
    list: Option<&str>,
    code: &'static str,
    mut visit: impl FnMut(&Record, &Value) -> bool + Send,
) -> DomainResult<bool> {
    let mut after = 0;
    loop {
        let rows = tx.owned_page(kind, list, after, PAGE).await?;
        for row in &rows {
            after = row.seq;
            if let Some(data) = &row.data {
                let opened = decode_record(account, kind, &row.id, data, code)?;
                if !visit(row, &opened) {
                    return Ok(false);
                }
            }
        }
        if rows.len() < PAGE {
            return Ok(true);
        }
    }
}

pub(super) struct PairedTransaction {
    raw: Box<dyn RecordTransaction>,
    account: Option<OpenAccount>,
    lists: HashMap<String, String>,
    task_projects: HashMap<String, String>,
    code: &'static str,
}

impl PairedTransaction {
    fn new(
        raw: Box<dyn RecordTransaction>,
        account: Option<OpenAccount>,
        code: &'static str,
    ) -> Self {
        Self {
            raw,
            account,
            code,
            lists: HashMap::new(),
            task_projects: HashMap::new(),
        }
    }

    pub(super) async fn stored(&mut self, keys: &[(Kind, String)]) -> DomainResult<Vec<Record>> {
        let rows = self.raw.lock(keys).await?;
        for row in &rows {
            let Some(data) = &row.data else {
                continue;
            };
            let list = list_of(row.kind, data);
            if let (Some(list), Some(group)) = (list, group_of(data)) {
                let previous = self.lists.insert(list.to_owned(), group.to_owned());
                if previous.is_some_and(|previous| previous != group) {
                    return Err(encrypted_account(self.code));
                }
            }
        }
        Ok(rows)
    }

    pub(super) fn open(&mut self, row: &mut Record) -> DomainResult<()> {
        if let Some(data) = &row.data {
            let opened = decode_record(self.account.as_ref(), row.kind, &row.id, data, self.code)?;
            if row.kind == Kind::Tasks
                && let Some(project) = sync::list_of(row.kind, &opened)
            {
                self.task_projects
                    .insert(row.id.clone(), project.to_owned());
            }
            row.data = Some(opened);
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
        let project = self.task_projects.get(id).map(String::as_str);
        for list in project.into_iter().map(Some).chain([None]) {
            let no_child = scan(
                self.raw.as_mut(),
                self.account.as_ref(),
                Kind::Tasks,
                list,
                self.code,
                |_, data| {
                    data.get("parentId").and_then(Value::as_str) != Some(id)
                        || sync::list_of(Kind::Tasks, data) != project
                },
            )
            .await?;
            if !no_child {
                return Ok(true);
            }
        }
        Ok(false)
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
            self.account.as_ref(),
            Kind::TimeEntries,
            None,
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
    fn open_metadata(&self, kind: &str, id: &str, data: &Value) -> DomainResult<Value> {
        let Some(OpenAccount { keys, retired, .. }) = &self.account else {
            return decode(None, kind, id, data, self.code);
        };
        let unavailable = |_| encrypted_account(self.code);
        let envelope = taskies_crypto::parse(data).map_err(unavailable)?;
        if envelope.kid == keys.kid().to_string() {
            return taskies_crypto::open(keys, kind, id, &envelope).map_err(unavailable);
        }

        let previous = taskies_crypto::older(keys, retired)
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
        if self.account.is_some()
            && let Some(Value::Object(task)) = &mut row.data
        {
            task.remove("occurrenceReceipt");
            if let Some(receipt) = self.raw.paired_receipts(&[id.to_owned()]).await?.get(id) {
                let opened = self.open_metadata(RECEIPT, id, receipt)?;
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
        let sealed = encode(self.account_key(), RECEIPT, &write.id, receipt, self.code)?;
        let metadata = BTreeMap::from([(write.id.clone(), sealed)]);
        self.store(&[write], &metadata).await
    }

    pub(super) async fn write(&mut self, writes: &[Write]) -> DomainResult<Vec<i64>> {
        self.store(writes, &BTreeMap::new()).await
    }

    fn account_key(&self) -> Option<&Keys> {
        self.account.as_ref().map(|account| &account.keys)
    }

    fn seal_row(&self, row: &Write, data: &Value) -> DomainResult<Value> {
        let kind = row.kind.as_str();
        let Some((list, group)) =
            sync::list_of(row.kind, data).and_then(|list| Some((list, self.lists.get(list)?)))
        else {
            return encode(self.account_key(), kind, &row.id, data, self.code);
        };
        let refusal = || encrypted_account(self.code);
        let account = self.account.as_ref().ok_or_else(refusal)?;
        let key = account
            .ring
            .writing(&account.keys, &account.trust, group)
            .ok_or_else(refusal)?;
        let Parts { shared, mut own } = sync::split(row.kind, data).ok_or_else(refusal)?;
        if row.kind == Kind::Projects {
            own.insert("group".to_owned(), json!(group));
        }
        let shared =
            taskies_crypto::seal_part(key, &mut OsRandom, Part::Shared, kind, &row.id, &shared)
                .map_err(|_| refusal())?;
        let own = if own.is_empty() {
            None
        } else {
            Some(
                taskies_crypto::seal_part(
                    &account.keys,
                    &mut OsRandom,
                    Part::Own,
                    kind,
                    &row.id,
                    &Value::Object(own),
                )
                .map_err(|_| refusal())?,
            )
        };
        Ok(json!(Shared {
            list: list.to_owned(),
            group: group.clone(),
            shared,
            own
        }))
    }

    async fn store(
        &mut self,
        writes: &[Write],
        metadata: &BTreeMap<String, Value>,
    ) -> DomainResult<Vec<i64>> {
        let mut sealed = writes.to_vec();
        for row in &mut sealed {
            if let Some(data) = &row.data
                && self.account.is_some()
            {
                row.kind
                    .check_incoming(&row.id, data)
                    .map_err(DomainError::validation)?;
                let change = Change {
                    kind: row.kind.as_str().to_owned(),
                    id: row.id.clone(),
                    data: Some(self.seal_row(row, data)?),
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
