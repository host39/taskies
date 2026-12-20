use taskies_domain::model::{Link, LinkApp, Task, TimeEntry};
use uuid::{Uuid, Variant, Version};

use crate::{DomainError, DomainResult, ENCRYPTION_ON, Kind, MAX_ID, SyncService};

const MAX_ENTRIES: usize = 250;

pub struct PairedTimeTarget {
    pub id: String,
    pub server: String,
    pub remote_id: String,
}

pub struct PairedTimeSnapshot {
    pub owner: Uuid,
    pub task_created_at: i64,
    pub generation: i64,
    pub entries: Vec<TimeEntry>,
}

impl SyncService {
    pub async fn paired_time(
        &self,
        user: Uuid,
        target: PairedTimeTarget,
    ) -> DomainResult<PairedTimeSnapshot> {
        if target.id.is_empty()
            || target.id.chars().count() > MAX_ID
            || target.id.chars().any(char::is_control)
            || !Uuid::parse_str(&target.remote_id).is_ok_and(|id| {
                id.get_variant() == Variant::RFC4122
                    && id.get_version() == Some(Version::SortRand)
                    && id.to_string() == target.remote_id
            })
        {
            return Err(DomainError::validation(
                "Use the selected task and its reciprocal link.",
            ));
        }
        if self.vault(user).await?.is_some() {
            return Err(DomainError::business_rule(
                ENCRYPTION_ON,
                "PAIRED_TIME_UNAVAILABLE",
            ));
        }
        let mut transaction = self.records.begin(user).await?;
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
        if !task.links.contains(&reference)
            || task.links.iter().any(|link| link.app == LinkApp::Habits)
        {
            return Err(DomainError::business_rule(
                "Time sync needs both task links and a task without a Habits link.",
                "PAIRED_TIME_UNAVAILABLE",
            ));
        }
        let (generation, rows) = transaction.paired_time(&target.id, MAX_ENTRIES + 1).await?;
        if rows.len() > MAX_ENTRIES {
            return Err(DomainError::business_rule(
                "Time sync supports at most 250 entries per task.",
                "PAIRED_TIME_TOO_MANY_ENTRIES",
            ));
        }
        let entries = rows
            .into_iter()
            .map(|record| {
                let time: TimeEntry = serde_json::from_value(record.data.unwrap_or_default())
                    .map_err(|error| DomainError::internal("paired_time.entry.invalid", error))?;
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
    }
}
