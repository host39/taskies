use jiff::Timestamp;
use serde_json::{Value, json};
use taskies_domain::{
    commands::TaskPatch,
    model::{Link, LinkApp, Task},
};
use uuid::Uuid;

use crate::{
    Accepted, DomainError, DomainResult, Kind, MAX_ID, Reason, Rejected, SyncService, Synced, Write,
};

pub struct PairedTitleEdit {
    pub id: String,
    pub base: i64,
    pub title: String,
    pub server: String,
    pub remote_id: String,
}

impl SyncService {
    pub async fn update_paired_title(
        &self,
        user: Uuid,
        edit: PairedTitleEdit,
    ) -> DomainResult<Synced> {
        if edit.id.is_empty()
            || edit.id.chars().count() > MAX_ID
            || edit.id.chars().any(char::is_control)
            || !(1..=(1_i64 << 53) - 1).contains(&edit.base)
        {
            return Err(DomainError::validation(
                "Use the selected task and its current sync sequence.",
            ));
        }
        if edit.title.contains('\0') {
            return Err(DomainError::validation(
                "Remove null characters from the title.",
            ));
        }
        if self.vault(user).await?.is_some() {
            return Err(DomainError::business_rule(
                crate::ENCRYPTION_ON,
                "TITLE_SYNC_UNAVAILABLE",
            ));
        }
        let mut transaction = self.records.begin(user).await?;
        let current = transaction
            .lock(&[(Kind::Tasks, edit.id.clone())])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| DomainError::not_found("Task", &edit.id))?;
        if current.seq != edit.base || current.data.is_none() {
            let response = Synced {
                cursor: current.seq,
                accepted: vec![],
                pull: vec![],
                more: false,
                rejected: vec![Rejected {
                    kind: "tasks".to_owned(),
                    id: edit.id,
                    reason: Reason::Conflict,
                    message: None,
                    current: Some(current),
                }],
            };
            transaction.commit().await?;
            return Ok(response);
        }
        let Some(Value::Object(mut data)) = current.data else {
            return Err(DomainError::not_found("Task", &edit.id));
        };
        let mut task: Task = serde_json::from_value(Value::Object(data.clone()))
            .map_err(|error| DomainError::internal("task.title.record.invalid", error))?;
        let counterpart = Link {
            app: LinkApp::Milestones,
            server: edit.server,
            id: edit.remote_id,
        };
        if !task.links.contains(&counterpart)
            || task.links.iter().any(|link| link.app == LinkApp::Habits)
        {
            return Err(DomainError::business_rule(
                "This Taskies task is unavailable for title sync.",
                "TITLE_SYNC_UNAVAILABLE",
            ));
        }
        let now = Timestamp::now().as_millisecond().max(current.updated_at);
        let mut seq = current.seq;
        if task.title != edit.title {
            task.apply(
                TaskPatch {
                    title: Some(edit.title.clone()),
                    ..Default::default()
                },
                now,
            )
            .map_err(|error| DomainError::validation(error.to_string()))?;
            if task.title != edit.title {
                return Err(DomainError::validation(
                    "This title cannot be mirrored unchanged.",
                ));
            }
            data.insert("title".to_owned(), json!(task.title));
            data.insert("updatedAt".to_owned(), json!(task.updated_at));
            seq = transaction
                .write(&[Write {
                    kind: Kind::Tasks,
                    id: edit.id.clone(),
                    data: Some(Value::Object(data)),
                    updated_at: now,
                }])
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| {
                    DomainError::internal("task.title.write.failed", "Missing task sequence")
                })?;
        }
        transaction.commit().await?;
        Ok(Synced {
            cursor: seq,
            accepted: vec![Accepted {
                kind: Kind::Tasks,
                id: edit.id,
                seq,
            }],
            rejected: vec![],
            pull: vec![],
            more: false,
        })
    }
}
