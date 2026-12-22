use jiff::Timestamp;
use serde_json::{Value, json};
use taskies_domain::model::{Link, LinkApp, Task};
use uuid::{Uuid, Variant, Version};

use crate::{
    Accepted, DomainError, DomainResult, ENCRYPTION_ON, Kind, MAX_ID, SyncService, Synced, Write,
};

pub struct PairedCompletionEdit {
    pub id: String,
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    pub done: bool,
}

impl SyncService {
    pub async fn update_paired_completion(
        &self,
        user: Uuid,
        edit: PairedCompletionEdit,
    ) -> DomainResult<Synced> {
        if edit.id.is_empty()
            || edit.id.chars().count() > MAX_ID
            || edit.id.chars().any(char::is_control)
            || !(1..=(1_i64 << 53) - 1).contains(&edit.base)
            || !Uuid::parse_str(&edit.remote_id).is_ok_and(|id| {
                id.get_variant() == Variant::RFC4122
                    && id.get_version() == Some(Version::SortRand)
                    && id.to_string() == edit.remote_id
            })
        {
            return Err(DomainError::validation(
                "Use the selected task and its current sync sequence.",
            ));
        }
        if self.vault(user).await?.is_some() {
            return Err(DomainError::business_rule(
                ENCRYPTION_ON,
                "COMPLETION_SYNC_UNAVAILABLE",
            ));
        }
        let mut transaction = self.records.begin(user).await?;
        let current = transaction
            .lock(&[(Kind::Tasks, edit.id.clone())])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| DomainError::not_found("Task", &edit.id))?;
        let Some(Value::Object(mut data)) = current.data else {
            return Err(DomainError::not_found("Task", &edit.id));
        };
        let mut task: Task = serde_json::from_value(Value::Object(data.clone()))
            .map_err(|error| DomainError::internal("task.completion.record.invalid", error))?;
        let reference = Link {
            app: LinkApp::Milestones,
            server: edit.server,
            id: edit.remote_id,
        };
        if !task.links.contains(&reference)
            || task.links.iter().any(|link| link.app == LinkApp::Habits)
            || task.recurrence.is_some()
            || transaction.has_task_children(&edit.id).await?
        {
            return Err(DomainError::business_rule(
                "Completion sync requires a linked nonrecurring leaf task.",
                "COMPLETION_SYNC_UNAVAILABLE",
            ));
        }
        if current.seq != edit.base {
            return Err(DomainError::business_rule(
                "The Taskies task changed during completion sync.",
                "COMPLETION_SYNC_CONFLICT",
            ));
        }

        let mut seq = current.seq;
        if task.completed_at.is_some() != edit.done {
            let at = Timestamp::now().as_millisecond().max(current.updated_at);
            if edit.done {
                task.complete(at);
            } else {
                task.reopen(at);
            }
            data.insert("completedAt".into(), json!(task.completed_at));
            data.insert("updatedAt".into(), json!(task.updated_at));
            seq = transaction
                .write(&[Write {
                    kind: Kind::Tasks,
                    id: edit.id.clone(),
                    data: Some(Value::Object(data)),
                    updated_at: at,
                }])
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| {
                    DomainError::internal("task.completion.write.failed", "Missing task sequence")
                })?;
        }
        transaction.commit().await?;
        Ok(Synced {
            cursor: seq,
            accepted: vec![Accepted {
                kind: Kind::Tasks,
                id: edit.id,
                seq,
                revived: false,
            }],
            ..Synced::default()
        })
    }
}
