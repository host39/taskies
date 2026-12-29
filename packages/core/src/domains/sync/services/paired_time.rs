use std::fmt;
use taskies_domain::model::{Link, LinkApp, Task, TimeEntry};
use uuid::Uuid;

use crate::domains::sync::services::paired_task::{linked, local_id, milestones_id};
use crate::{DomainError, DomainResult, Kind, SyncService};

const MAX_ENTRIES: usize = 250;

pub struct PairedTimeTarget {
    pub id: String,
    pub server: String,
    pub remote_id: String,
}

impl fmt::Debug for PairedTimeTarget {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedTimeTarget")
            .finish_non_exhaustive()
    }
}

pub struct PairedTimeSnapshot {
    pub owner: Uuid,
    pub task_created_at: i64,
    pub generation: i64,
    pub entries: Vec<TimeEntry>,
}

impl fmt::Debug for PairedTimeSnapshot {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedTimeSnapshot")
            .field("generation", &self.generation)
            .field("entries", &self.entries.len())
            .finish_non_exhaustive()
    }
}

impl SyncService {
    pub async fn paired_time(
        &self,
        user: Uuid,
        target: PairedTimeTarget,
    ) -> DomainResult<PairedTimeSnapshot> {
        if !local_id(&target.id) || !milestones_id(&target.remote_id) {
            return Err(DomainError::validation(
                "Use the selected task and its reciprocal link.",
            ));
        }
        self.paired(
            user,
            &[(Kind::Tasks, target.id.clone())],
            "PAIRED_TIME_UNAVAILABLE",
            |mut transaction| async move {
                let task = transaction
                    .lock(&[(Kind::Tasks, target.id.clone())])
                    .await?
                    .into_iter()
                    .next()
                    .and_then(|record| record.data)
                    .ok_or_else(|| DomainError::not_found("Task", &target.id))?;
                let task: Task = serde_json::from_value(task)
                    .map_err(|error| DomainError::internal("paired_time.task.invalid", error))?;
                let reference = Link {
                    app: LinkApp::Milestones,
                    server: target.server,
                    id: target.remote_id,
                };
                if !linked(&task, &reference) {
                    return Err(DomainError::business_rule(
                        "Time sync needs both task links and a task without a Habits link.",
                        "PAIRED_TIME_UNAVAILABLE",
                    ));
                }
                let (generation, rows) =
                    transaction.paired_time(&target.id, MAX_ENTRIES + 1).await?;
                if rows.len() > MAX_ENTRIES {
                    return Err(DomainError::business_rule(
                        "Time sync supports at most 250 entries per task.",
                        "PAIRED_TIME_TOO_MANY_ENTRIES",
                    ));
                }
                let entries = rows
                    .into_iter()
                    .map(|record| {
                        let time: TimeEntry =
                            serde_json::from_value(record.data.unwrap_or_default()).map_err(
                                |error| DomainError::internal("paired_time.entry.invalid", error),
                            )?;
                        if time.id != record.id || time.task_id != target.id {
                            return Err(DomainError::internal(
                                "paired_time.entry.invalid",
                                "Time entry identity changed.",
                            ));
                        }
                        Ok(time)
                    })
                    .collect::<DomainResult<_>>()?;
                transaction.commit().await?;
                Ok(PairedTimeSnapshot {
                    owner: user,
                    task_created_at: task.created_at,
                    generation,
                    entries,
                })
            },
        )
        .await
    }
}
