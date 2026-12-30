use jiff::Timestamp;
use std::fmt;
use taskies_domain::model::{Link, LinkApp, Task};
use uuid::Uuid;

use crate::domains::sync::services::paired_task::{accepted, linked, local_id, milestones_id};
use crate::{DomainError, DomainResult, Kind, SyncService, Synced};

pub struct PairedDeletionTarget {
    pub id: String,
    pub server: String,
    pub remote_id: String,
}

impl fmt::Debug for PairedDeletionTarget {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedDeletionTarget")
            .finish_non_exhaustive()
    }
}

impl PairedDeletionTarget {
    fn reference(self) -> DomainResult<(String, Link)> {
        if !local_id(&self.id) || !milestones_id(&self.remote_id) {
            return Err(DomainError::validation(
                "Use the selected task and its reciprocal link.",
            ));
        }
        Ok((
            self.id,
            Link {
                app: LinkApp::Milestones,
                server: self.server,
                id: self.remote_id,
            },
        ))
    }
}

impl SyncService {
    pub async fn paired_deletion_state(
        &self,
        user: Uuid,
        target: PairedDeletionTarget,
    ) -> DomainResult<Synced> {
        let (id, reference) = target.reference()?;
        let mut targets = vec![(Kind::Tasks, id.clone())];
        if let Some(parent) = self.proof_parent(user, &id).await? {
            targets.push((Kind::Tasks, parent));
        }
        self.paired(
            user,
            &targets,
            "PAIRED_DELETE_UNAVAILABLE",
            |mut transaction| async move {
                let current = transaction
                    .lock(&[(Kind::Tasks, id.clone())])
                    .await?
                    .into_iter()
                    .next();
                let proved = match current {
                    Some(mut row) if row.data.is_some() => {
                        let task: Task = serde_json::from_value(
                            row.data.take().unwrap_or_default(),
                        )
                        .map_err(|error| {
                            DomainError::internal("task.deletion.record.invalid", error)
                        })?;
                        let verified = linked(&task, &reference)
                            && !transaction.has_task_children(&id).await?;
                        row.data = Some(serde_json::json!({"id": id}));
                        verified.then_some(row)
                    }
                    Some(row) if transaction.proved(&id, &reference).await? => Some(row),
                    _ => None,
                };
                transaction.commit().await?;
                Ok(Synced {
                    cursor: proved.as_ref().map_or(0, |row| row.seq),
                    pull: proved.into_iter().collect(),
                    ..Synced::default()
                })
            },
        )
        .await
    }

    pub async fn delete_paired_task(
        &self,
        user: Uuid,
        target: PairedDeletionTarget,
        base: i64,
    ) -> DomainResult<Synced> {
        let (id, reference) = target.reference()?;
        if !(1..=(1_i64 << 53) - 1).contains(&base) {
            return Err(DomainError::validation(
                "Use the reviewed Taskies task revision.",
            ));
        }
        self.paired(
            user,
            &[(Kind::Tasks, id.clone())],
            "PAIRED_DELETE_UNAVAILABLE",
            |mut transaction| async move {
                let current = transaction
                    .lock(&[(Kind::Tasks, id.clone())])
                    .await?
                    .into_iter()
                    .next()
                    .ok_or_else(|| DomainError::not_found("Task", &id))?;
                let data = current
                    .data
                    .ok_or_else(|| DomainError::not_found("Task", &id))?;
                if current.seq != base {
                    return Err(DomainError::business_rule(
                        "The Taskies task changed after the reviewed revision.",
                        "PAIRED_DELETE_CONFLICT",
                    ));
                }
                let task: Task = serde_json::from_value(data.clone()).map_err(|error| {
                    DomainError::internal("task.deletion.record.invalid", error)
                })?;
                if !linked(&task, &reference) || transaction.has_task_children(&id).await? {
                    return Err(DomainError::business_rule(
                        "Deletion sync requires the linked leaf task.",
                        "PAIRED_DELETE_UNAVAILABLE",
                    ));
                }
                let now = Timestamp::now().as_millisecond().max(current.updated_at);
                let seq = transaction.delete(id.clone(), &data, now).await?;
                transaction.commit().await?;
                Ok(accepted(Kind::Tasks, id, seq))
            },
        )
        .await
    }
}
