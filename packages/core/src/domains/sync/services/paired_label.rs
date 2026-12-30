use jiff::Timestamp;
use serde_json::{Value, json};
use std::fmt;
use taskies_domain::model::{Label, Link, LinkApp, Task};
use uuid::Uuid;

use crate::domains::sync::services::paired_task::{accepted, linked, local_id, milestones_id};
use crate::{DomainError, DomainResult, Kind, SyncService, Synced, Write};

pub struct PairedLabelEdit {
    pub id: String,
    pub base: i64,
    pub task_id: String,
    pub task_base: i64,
    pub server: String,
    pub remote_task: String,
    pub remote_label: String,
    pub linked: bool,
    pub verify_assignment: bool,
}

impl fmt::Debug for PairedLabelEdit {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedLabelEdit")
            .field("base", &self.base)
            .field("task_base", &self.task_base)
            .finish_non_exhaustive()
    }
}

fn unavailable() -> DomainError {
    DomainError::business_rule(
        "The reciprocal Milestones task or selected label changed.",
        "PAIRED_LABEL_UNAVAILABLE",
    )
}

impl SyncService {
    pub async fn update_paired_label(
        &self,
        user: Uuid,
        edit: PairedLabelEdit,
    ) -> DomainResult<Synced> {
        if !local_id(&edit.id)
            || !local_id(&edit.task_id)
            || !milestones_id(&edit.remote_task)
            || !milestones_id(&edit.remote_label)
            || [edit.base, edit.task_base]
                .iter()
                .any(|seq| !(1..=(1_i64 << 53) - 1).contains(seq))
        {
            return Err(DomainError::validation(
                "Use the existing label and linked task at their current revisions.",
            ));
        }
        let targets = &[
            (Kind::Tasks, edit.task_id.clone()),
            (Kind::Labels, edit.id.clone()),
        ];
        self.paired(
            user,
            targets,
            "PAIRED_LABEL_UNAVAILABLE",
            |mut tx| async move {
                let rows = tx.lock(targets).await?;
                let task = rows
                    .iter()
                    .find(|row| row.kind == Kind::Tasks && row.seq == edit.task_base)
                    .and_then(|row| row.data.clone())
                    .ok_or_else(unavailable)?;
                let task: Task = serde_json::from_value(task)
                    .map_err(|error| DomainError::internal("paired_label.task.invalid", error))?;
                let task_link = Link {
                    app: LinkApp::Milestones,
                    server: edit.server.clone(),
                    id: edit.remote_task,
                };
                if !linked(&task, &task_link) {
                    return Err(unavailable());
                }
                // Labels that belong to a different home account are intentionally absent
                // from the same owner's transaction.
                let current = rows
                    .into_iter()
                    .find(|row| row.kind == Kind::Labels && row.seq == edit.base)
                    .ok_or_else(unavailable)?;
                let Some(Value::Object(mut data)) = current.data else {
                    return Err(unavailable());
                };
                let mut label: Label = serde_json::from_value(Value::Object(data.clone()))
                    .map_err(|error| DomainError::internal("paired_label.label.invalid", error))?;
                let reference = Link {
                    app: LinkApp::Milestones,
                    server: edit.server,
                    id: edit.remote_label,
                };
                let present = label.links.contains(&reference);
                if edit.verify_assignment
                    && (!edit.linked || !present || !task.labels.contains(&edit.id))
                {
                    return Err(unavailable());
                }
                let mut sequence = current.seq;
                if present != edit.linked {
                    if edit.linked {
                        label.links.push(reference);
                    } else {
                        label.links.retain(|link| link != &reference);
                    }
                    label
                        .check()
                        .map_err(|error| DomainError::validation(error.to_string()))?;
                    if label.links.is_empty() {
                        data.remove("links");
                    } else {
                        data.insert("links".into(), json!(label.links));
                    }
                    let at = Timestamp::now().as_millisecond().max(current.updated_at);
                    data.insert("updatedAt".into(), json!(at));
                    sequence = tx
                        .write(&[Write {
                            kind: Kind::Labels,
                            id: edit.id.clone(),
                            data: Some(Value::Object(data)),
                            updated_at: at,
                        }])
                        .await?
                        .into_iter()
                        .next()
                        .ok_or_else(|| {
                            DomainError::internal("paired_label.write.failed", "Missing sequence")
                        })?;
                }
                tx.commit().await?;
                Ok(accepted(Kind::Labels, edit.id, sequence))
            },
        )
        .await
    }
}

/// Only the exact paired write changes a label's links. An ordinary label edit keeps the
/// confirmed ones, so a stale or partial copy cannot drop or forge a pairing.
pub(crate) fn preserve_links(
    kind: Kind,
    data: &mut Option<Value>,
    current: Option<&crate::Record>,
) {
    if kind != Kind::Labels || data.as_ref().is_some_and(crate::domains::sync::encrypted) {
        return;
    }
    let Some(Value::Object(desired)) = data else {
        return;
    };
    let confirmed = current
        .and_then(|row| row.data.as_ref())
        .and_then(|value| value.get("links"));
    if let Some(confirmed) = confirmed {
        desired.insert("links".into(), confirmed.clone());
    } else {
        desired.remove("links");
    }
}
