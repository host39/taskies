use jiff::Timestamp;
use serde_json::{Value, json};
use taskies_domain::model::{Link, LinkApp, Task};
use uuid::{Uuid, Variant, Version};

use crate::{
    Accepted, Change, DomainError, DomainResult, ENCRYPTION_ON, Kind, MAX_ID, SyncService, Synced,
    Write,
};

pub struct PairedLinkEdit {
    pub id: String,
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    pub created_at: i64,
}

impl SyncService {
    pub async fn add_paired_link(&self, user: Uuid, edit: PairedLinkEdit) -> DomainResult<Synced> {
        if edit.id.is_empty()
            || edit.id.chars().count() > MAX_ID
            || edit.id.chars().any(char::is_control)
            || !(1..=(1_i64 << 53) - 1).contains(&edit.base)
            || !(0..253_402_300_800_000).contains(&edit.created_at)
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
                "PAIRED_LINK_UNAVAILABLE",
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
            return Err(DomainError::not_found("Task", edit.id));
        };
        let mut task: Task = serde_json::from_value(Value::Object(data.clone()))
            .map_err(|error| DomainError::internal("task.link.record.invalid", error))?;
        if task.created_at != edit.created_at {
            return Err(DomainError::business_rule(
                "The selected Taskies task was replaced.",
                "PAIRED_LINK_CONFLICT",
            ));
        }
        let reference = Link {
            app: LinkApp::Milestones,
            server: edit.server,
            id: edit.remote_id,
        };
        let mut seq = current.seq;
        if !task.links.contains(&reference) {
            if current.seq != edit.base
                || task
                    .links
                    .iter()
                    .any(|link| link.app == LinkApp::Milestones && link.server == reference.server)
            {
                return Err(DomainError::business_rule(
                    "The selected Taskies link has changed.",
                    "PAIRED_LINK_CONFLICT",
                ));
            }
            task.links.push(reference);
            let now = Timestamp::now().as_millisecond().max(current.updated_at);
            data.insert("links".to_owned(), json!(task.links));
            data.insert("updatedAt".to_owned(), json!(now));
            let change = Change {
                kind: "tasks".to_owned(),
                id: edit.id.clone(),
                data: Some(Value::Object(data)),
                updated_at: now,
                base: Some(edit.base),
            };
            change.check().map_err(DomainError::validation)?;
            seq = transaction
                .write(&[Write {
                    kind: Kind::Tasks,
                    id: edit.id.clone(),
                    data: change.data,
                    updated_at: now,
                }])
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| {
                    DomainError::internal("task.link.write.failed", "Missing task sequence")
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
            rejected: Vec::new(),
            pull: Vec::new(),
            more: false,
            shares: None,
        })
    }
}
