//! A paired recurrence advances with its receipt in the same Taskies record transaction.

use jiff::{Timestamp, civil::DateTime};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fmt;
use taskies_domain::model::{Due, LinkApp, Recurrence, Task};
use uuid::Uuid;

use crate::domains::sync::services::sync_service::encrypted_account;
use crate::{DomainError, DomainResult, Kind, Record, SyncService, Write};

const RECEIPT: &str = "occurrenceReceipt";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceSummary {
    pub id: Uuid,
    pub version: u32,
    pub next_occurrence: Option<Due>,
    pub last_completed_at: Option<i64>,
    pub total: u32,
}

#[derive(Deserialize, Serialize)]
struct Receipt {
    summary: OccurrenceSummary,
    before: Option<BeforeCompletion>,
}

#[derive(Deserialize, Serialize)]
struct BeforeCompletion {
    due: Option<Due>,
    start: Option<Due>,
    recurrence: Recurrence,
    last_completed_at: Option<i64>,
    total: u32,
}

pub enum OccurrenceAction {
    Complete(String),
    Undo(Uuid),
}

impl fmt::Debug for OccurrenceAction {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Complete(_) => formatter.write_str("Complete(..)"),
            Self::Undo(_) => formatter.write_str("Undo(..)"),
        }
    }
}

pub struct OccurrenceEdit {
    pub id: Uuid,
    pub base: i64,
    pub action: OccurrenceAction,
}

impl fmt::Debug for OccurrenceEdit {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OccurrenceEdit")
            .field("base", &self.base)
            .field("action", &self.action)
            .finish_non_exhaustive()
    }
}

pub struct OccurrenceResult {
    pub seq: i64,
    pub summary: Option<OccurrenceSummary>,
}

impl fmt::Debug for OccurrenceResult {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OccurrenceResult")
            .field("seq", &self.seq)
            .field("has_summary", &self.summary.is_some())
            .finish_non_exhaustive()
    }
}

impl SyncService {
    pub async fn occurrence(&self, user: Uuid, task: &str) -> DomainResult<OccurrenceResult> {
        self.paired(
            user,
            &[(Kind::Tasks, task.to_owned())],
            "OCCURRENCE_UNAVAILABLE",
            |mut transaction| async move {
                let record = transaction.occurrence_task(task).await?;
                let (_, receipt) = paired_task(&record)?;
                transaction.commit().await?;
                Ok(result(record.seq, receipt))
            },
        )
        .await
    }

    pub async fn change_occurrence(
        &self,
        user: Uuid,
        task: &str,
        edit: OccurrenceEdit,
    ) -> DomainResult<OccurrenceResult> {
        self.paired(
            user,
            &[(Kind::Tasks, task.to_owned())],
            "OCCURRENCE_UNAVAILABLE",
            |mut transaction| async move {
                let record = transaction.occurrence_task(task).await?;
                let (mut current, receipt) = paired_task(&record)?;
                if receipt
                    .as_ref()
                    .is_some_and(|receipt| receipt.summary.id == edit.id)
                    || record.seq != edit.base
                {
                    transaction.commit().await?;
                    return Ok(result(record.seq, receipt));
                }
                if transaction.has_task_children(task).await? {
                    return Err(DomainError::validation(
                        "A paired occurrence can be recorded only on a task without subtasks.",
                    ));
                }
                let now = Timestamp::now().as_millisecond();
                let updated_at = now.max(current.updated_at);
                let next = match edit.action {
                    OccurrenceAction::Complete(local) => complete(
                        &mut current,
                        receipt,
                        edit.id,
                        now,
                        local.parse().map_err(|_| {
                            DomainError::validation("Use a local completion date and time.")
                        })?,
                    )?,
                    OccurrenceAction::Undo(id) => undo(&mut current, receipt, id, edit.id, now)?,
                };
                let Some(Value::Object(mut data)) = record.data else {
                    return Err(DomainError::not_found("Task", task));
                };
                data.insert("due".to_owned(), json!(current.due));
                data.insert("start".to_owned(), json!(current.start));
                data.insert("recurrence".to_owned(), json!(current.recurrence));
                data.insert("completedAt".to_owned(), json!(current.completed_at));
                data.insert("updatedAt".to_owned(), json!(updated_at));
                data.insert(RECEIPT.to_owned(), json!(next));
                let seq = transaction
                    .write_occurrence(
                        Write {
                            kind: Kind::Tasks,
                            id: task.to_owned(),
                            data: Some(Value::Object(data)),
                            updated_at,
                        },
                        &json!(next),
                    )
                    .await?
                    .into_iter()
                    .next()
                    .ok_or_else(|| {
                        DomainError::internal("occurrence.write.failed", "Missing task sequence")
                    })?;
                transaction.commit().await?;
                Ok(result(seq, Some(next)))
            },
        )
        .await
    }
}

fn result(seq: i64, receipt: Option<Receipt>) -> OccurrenceResult {
    OccurrenceResult {
        seq,
        summary: receipt.map(|receipt| receipt.summary),
    }
}

fn paired_task(record: &Record) -> DomainResult<(Task, Option<Receipt>)> {
    let Some(data) = record.data.as_ref() else {
        return Err(DomainError::not_found("Task", &record.id));
    };
    if crate::domains::sync::encrypted(data) {
        return Err(encrypted_account("OCCURRENCE_UNAVAILABLE"));
    }
    let task: Task = serde_json::from_value(data.clone())
        .map_err(|error| DomainError::internal("occurrence.task.invalid", error))?;
    if !task
        .links
        .iter()
        .any(|link| link.app == LinkApp::Milestones)
        || task.links.iter().any(|link| link.app == LinkApp::Habits)
    {
        return Err(DomainError::business_rule(
            "Select a recurring Milestones task without a Habits link.",
            "OCCURRENCE_UNAVAILABLE",
        ));
    }
    let receipt = data
        .get(RECEIPT)
        .map(|value| serde_json::from_value(value.clone()))
        .transpose()
        .map_err(|error| DomainError::internal("occurrence.receipt.invalid", error))?;
    Ok((task, receipt))
}

fn complete(
    task: &mut Task,
    receipt: Option<Receipt>,
    id: Uuid,
    now: i64,
    local: DateTime,
) -> DomainResult<Receipt> {
    let recurrence = task
        .recurrence
        .clone()
        .filter(|_| task.completed_at.is_none())
        .ok_or_else(|| DomainError::validation("Select an open recurring task."))?;
    let previous = receipt.as_ref().map(|receipt| &receipt.summary);
    let before = BeforeCompletion {
        due: task.due,
        start: task.start,
        recurrence,
        last_completed_at: previous.and_then(|previous| previous.last_completed_at),
        total: previous.map_or(0, |previous| previous.total),
    };
    let next_occurrence = if let Some(next) = task.roll(now, local) {
        *task = next;
        task.due
    } else {
        task.complete(now);
        None
    };
    Ok(Receipt {
        summary: OccurrenceSummary {
            id,
            version: increment(previous.map_or(0, |previous| previous.version))?,
            total: increment(before.total)?,
            last_completed_at: Some(now),
            next_occurrence,
        },
        before: Some(before),
    })
}

fn undo(
    task: &mut Task,
    receipt: Option<Receipt>,
    completion: Uuid,
    id: Uuid,
    now: i64,
) -> DomainResult<Receipt> {
    let Some(Receipt {
        summary,
        before: Some(before),
    }) = receipt.filter(|receipt| receipt.summary.id == completion)
    else {
        return Err(DomainError::validation(
            "Undo the latest recurring completion.",
        ));
    };
    task.completed_at = None;
    task.updated_at = now;
    task.due = before.due;
    task.start = before.start;
    task.recurrence = Some(before.recurrence);
    Ok(Receipt {
        summary: OccurrenceSummary {
            id,
            version: increment(summary.version)?,
            total: before.total,
            last_completed_at: before.last_completed_at,
            next_occurrence: before.due,
        },
        before: None,
    })
}

fn increment(value: u32) -> DomainResult<u32> {
    value
        .checked_add(1)
        .ok_or_else(|| DomainError::validation("The recurrence limit was reached."))
}

// A normal client can edit its task, but cannot supply or remove any receipt. The account
// sync path also refuses a stale full snapshot that would undo an accepted schedule change.
pub(super) fn preserve_receipt(
    kind: Kind,
    data: &mut Option<Value>,
    current: Option<&Record>,
) -> bool {
    if kind != Kind::Tasks {
        return false;
    }
    let stored = current.and_then(|record| record.data.as_ref());
    let receipt = stored.and_then(|value| value.get(RECEIPT));
    if data.as_ref().is_some_and(crate::domains::sync::encrypted) {
        return false;
    }
    let Some(Value::Object(desired)) = data else {
        return receipt.is_some();
    };
    desired.remove(RECEIPT);
    let (Some(stored), Some(receipt)) = (stored, receipt) else {
        return false;
    };
    desired.insert(RECEIPT.to_owned(), receipt.clone());
    ["start", "due", "recurrence", "completedAt"]
        .into_iter()
        .any(|field| desired.get(field) != stored.get(field))
}
