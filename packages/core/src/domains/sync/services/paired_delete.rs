use jiff::Timestamp;
use std::fmt;
use taskies_domain::model::{Link, LinkApp, Task};
use uuid::Uuid;

use crate::domains::sync::services::paired_task::{
    accepted, linked, local_id, milestones_id, write_task,
};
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
        self.require_plaintext(user, "PAIRED_DELETE_UNAVAILABLE")
            .await?;
        let mut transaction = self.records.begin(user).await?;
        let current = transaction
            .lock(&[(Kind::Tasks, id.clone())])
            .await?
            .into_iter()
            .next();
        let live = current.and_then(|record| record.data.clone().map(|data| (record, data)));
        let proved = if let Some((record, data)) = live {
            let task: Task = serde_json::from_value(data)
                .map_err(|error| DomainError::internal("task.deletion.record.invalid", error))?;
            let leaf = !transaction.has_task_children(&id).await?;
            transaction.commit().await?;
            (leaf && linked(&task, &reference)).then_some(record)
        } else {
            transaction.commit().await?;
            self.records
                .paired_tombstone(user, &id, &reference.server, &reference.id)
                .await?
        };
        Ok(Synced {
            cursor: proved.as_ref().map_or(0, |row| row.seq),
            pull: proved.into_iter().collect(),
            ..Synced::default()
        })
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
        self.require_plaintext(user, "PAIRED_DELETE_UNAVAILABLE")
            .await?;
        let mut transaction = self.records.begin(user).await?;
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
        let task: Task = serde_json::from_value(data)
            .map_err(|error| DomainError::internal("task.deletion.record.invalid", error))?;
        if !linked(&task, &reference) || transaction.has_task_children(&id).await? {
            return Err(DomainError::business_rule(
                "Deletion sync requires the linked leaf task.",
                "PAIRED_DELETE_UNAVAILABLE",
            ));
        }
        let now = Timestamp::now().as_millisecond().max(current.updated_at);
        let seq = write_task(
            transaction.as_mut(),
            &id,
            None,
            now,
            "task.deletion.write.failed",
        )
        .await?;
        transaction.commit().await?;
        Ok(accepted(Kind::Tasks, id, seq))
    }
}
