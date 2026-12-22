use jiff::Timestamp;
use taskies_domain::model::{Link, LinkApp, Task};
use uuid::{Uuid, Variant, Version};

use crate::{
    Accepted, DomainError, DomainResult, ENCRYPTION_ON, Kind, MAX_ID, SyncService, Synced, Write,
};

pub struct PairedDeletionTarget {
    pub id: String,
    pub server: String,
    pub remote_id: String,
}

impl PairedDeletionTarget {
    fn reference(self) -> DomainResult<(String, Link)> {
        if self.id.is_empty()
            || self.id.chars().count() > MAX_ID
            || self.id.chars().any(char::is_control)
            || !Uuid::parse_str(&self.remote_id).is_ok_and(|id| {
                id.get_variant() == Variant::RFC4122
                    && id.get_version() == Some(Version::SortRand)
                    && id.to_string() == self.remote_id
            })
        {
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
        self.require_paired_deletion(user).await?;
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
            (leaf && eligible(&task, &reference)).then_some(record)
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
        self.require_paired_deletion(user).await?;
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
        if !eligible(&task, &reference) || transaction.has_task_children(&id).await? {
            return Err(DomainError::business_rule(
                "Deletion sync requires the linked leaf task.",
                "PAIRED_DELETE_UNAVAILABLE",
            ));
        }
        let now = Timestamp::now().as_millisecond().max(current.updated_at);
        let seq = transaction
            .write(&[Write {
                kind: Kind::Tasks,
                id: id.clone(),
                data: None,
                updated_at: now,
            }])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                DomainError::internal("task.deletion.write.failed", "Missing task sequence")
            })?;
        transaction.commit().await?;
        Ok(Synced {
            cursor: seq,
            accepted: vec![Accepted {
                kind: Kind::Tasks,
                id,
                seq,
                revived: false,
            }],
            ..Synced::default()
        })
    }

    async fn require_paired_deletion(&self, user: Uuid) -> DomainResult<()> {
        if self.vault(user).await?.is_some() {
            return Err(DomainError::business_rule(
                ENCRYPTION_ON,
                "PAIRED_DELETE_UNAVAILABLE",
            ));
        }
        Ok(())
    }
}

fn eligible(task: &Task, reference: &Link) -> bool {
    task.links.contains(reference) && !task.links.iter().any(|link| link.app == LinkApp::Habits)
}
