use jiff::Timestamp;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt;
use taskies_domain::{
    commands::NewTask,
    model::{Link, LinkApp, Task},
};
use uuid::{Uuid, Version};

use crate::domains::sync::services::paired_task::{accepted, local_id, write_task};
use crate::{
    Change, DomainError, DomainResult, Kind, SyncService, Synced, domains::attachments::hex,
};

pub struct PairedTaskCreate {
    pub project_id: String,
    pub title: String,
    pub server: String,
    pub peer_user_id: String,
    pub remote_id: String,
}

impl fmt::Debug for PairedTaskCreate {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedTaskCreate")
            .finish_non_exhaustive()
    }
}

impl SyncService {
    /// Creates one selected Milestones task, or returns the current sequence on replay.
    pub async fn create_paired_task(
        &self,
        user: Uuid,
        edit: PairedTaskCreate,
    ) -> DomainResult<Synced> {
        let owner = user.to_string();
        let peer = Uuid::parse_str(&edit.peer_user_id)
            .ok()
            .filter(|id| id.to_string() == edit.peer_user_id)
            .ok_or_else(|| DomainError::validation("Choose a verified Milestones account."))?;
        let remote = Uuid::parse_str(&edit.remote_id)
            .ok()
            .filter(|id| {
                id.get_version() == Some(Version::SortRand) && id.to_string() == edit.remote_id
            })
            .ok_or_else(|| DomainError::validation("Choose one Milestones task."))?;
        if !local_id(&edit.project_id)
            || !(1..=160).contains(&edit.title.chars().count())
            || edit.title.contains('\0')
            || edit.title.trim() != edit.title
            || edit.server.len() > 2048
        {
            return Err(DomainError::validation(
                "Use a valid task title, project, and account binding.",
            ));
        }
        // Keep this tuple in step with the Taskies client, which stores the intended id
        // before making the first request. The project is excluded so a retry never
        // creates a second copy in a different project.
        let input = json!([owner, edit.server, peer, "tasks", remote]);
        let digest = Sha256::digest(input.to_string().as_bytes());
        let id = format!("milestones-{}", hex(&digest));
        let link = Link {
            app: LinkApp::Milestones,
            server: edit.server,
            id: edit.remote_id,
        };
        self.paired(user, "PAIRED_CREATE_UNAVAILABLE", |mut tx| async move {
            let rows = tx
                .lock(&[
                    (Kind::Projects, edit.project_id.clone()),
                    (Kind::Tasks, id.clone()),
                ])
                .await?;
            if !rows
                .iter()
                .any(|row| row.kind == Kind::Projects && row.data.is_some())
            {
                return Err(DomainError::not_found("Project", edit.project_id));
            }
            let seq = if let Some(record) = rows.iter().find(|row| row.kind == Kind::Tasks) {
                let current = record
                    .data
                    .as_ref()
                    .and_then(|data| serde_json::from_value::<Task>(data.clone()).ok())
                    .filter(|task| {
                        task.project_id == edit.project_id && task.links.contains(&link)
                    });
                if current.is_none() {
                    return Err(DomainError::business_rule(
                        "This imported task ID already belongs to a different or deleted record.",
                        "PAIRED_CREATE_CONFLICT",
                    ));
                }
                record.seq
            } else {
                let now = Timestamp::now().as_millisecond();
                let mut task = NewTask {
                    title: edit.title,
                    project_id: edit.project_id,
                    ..Default::default()
                }
                .create(id.clone(), now)
                .map_err(|error| DomainError::validation(error.to_string()))?;
                task.links.push(link);
                let data: Value = json!(task);
                let change = Change {
                    source_list: None,
                    kind: "tasks".to_owned(),
                    id: id.clone(),
                    base: None,
                    data: Some(data),
                    updated_at: now,
                };
                change.check().map_err(DomainError::validation)?;
                write_task(&mut tx, &id, change.data, now, "task.create.paired.failed").await?
            };
            tx.commit().await?;
            Ok(accepted(Kind::Tasks, id, seq))
        })
        .await
    }
}
