use jiff::Timestamp;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use taskies_domain::{
    commands::NewTask,
    model::{Link, LinkApp, Task},
};
use uuid::{Uuid, Version};

use crate::{
    Accepted, Change, DomainError, DomainResult, ENCRYPTION_ON, Kind, MAX_ID, SyncService, Synced,
    Write,
    domains::{attachments::hex, sync::encrypted},
};

pub struct PairedTaskCreate {
    pub project_id: String,
    pub title: String,
    pub server: String,
    pub peer_user_id: String,
    pub remote_id: String,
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
        if edit.project_id.is_empty()
            || edit.project_id.chars().count() > MAX_ID
            || edit.project_id.chars().any(char::is_control)
            || !(1..=160).contains(&edit.title.chars().count())
            || edit.title.contains('\0')
            || edit.title.trim() != edit.title
            || edit.server.len() > 2048
        {
            return Err(DomainError::validation(
                "Use a valid task title, project, and account binding.",
            ));
        }
        if self.vault(user).await?.is_some() {
            return Err(DomainError::business_rule(
                ENCRYPTION_ON,
                "PAIRED_CREATE_UNAVAILABLE",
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
        let mut transaction = self.records.begin(user).await?;
        let rows = transaction
            .lock(&[
                (Kind::Projects, edit.project_id.clone()),
                (Kind::Tasks, id.clone()),
            ])
            .await?;
        if !rows.iter().any(|row| {
            row.kind == Kind::Projects && row.data.as_ref().is_some_and(|data| !encrypted(data))
        }) {
            return Err(DomainError::not_found("Project", edit.project_id));
        }
        let seq = if let Some(record) = rows.iter().find(|row| row.kind == Kind::Tasks) {
            let current = record
                .data
                .as_ref()
                .and_then(|data| serde_json::from_value::<Task>(data.clone()).ok())
                .filter(|task| task.project_id == edit.project_id && task.links.contains(&link));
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
                kind: "tasks".to_owned(),
                id: id.clone(),
                base: None,
                data: Some(data),
                updated_at: now,
            };
            change.check().map_err(DomainError::validation)?;
            transaction
                .write(&[Write {
                    kind: Kind::Tasks,
                    id: id.clone(),
                    data: change.data,
                    updated_at: now,
                }])
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| {
                    DomainError::internal("task.create.paired.failed", "Missing task sequence")
                })?
        };
        transaction.commit().await?;
        Ok(Synced {
            cursor: seq,
            accepted: vec![Accepted {
                kind: Kind::Tasks,
                id,
                seq,
                revived: false,
            }],
            rejected: vec![],
            pull: vec![],
            more: false,
            shares: None,
        })
    }
}
