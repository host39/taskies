use jiff::Timestamp;
use serde_json::{Value, json};
use taskies_domain::model::{Label, Link, LinkApp, Task};
use uuid::{Uuid, Variant, Version};

use crate::{
    Accepted, DomainError, DomainResult, ENCRYPTION_ON, Kind, MAX_ID, SyncService, Synced, Write,
};

pub struct PairedLabelEdit {
    pub id: String,
    pub base: i64,
    pub task_id: String,
    pub task_base: i64,
    pub server: String,
    pub remote_task: String,
    pub remote_label: String,
    pub linked: bool,
    pub verify_assignment: bool,
}

fn local_id(id: &str) -> bool {
    !id.is_empty() && id.chars().count() <= MAX_ID && !id.chars().any(char::is_control)
}

fn milestones_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|value| {
        value.get_variant() == Variant::RFC4122
            && value.get_version() == Some(Version::SortRand)
            && value.to_string() == id
    })
}

fn unavailable() -> DomainError {
    DomainError::business_rule(
        "The reciprocal Milestones task or selected label changed.",
        "PAIRED_LABEL_UNAVAILABLE",
    )
}

impl SyncService {
    pub async fn update_paired_label(
        &self,
        user: Uuid,
        edit: PairedLabelEdit,
    ) -> DomainResult<Synced> {
        if !local_id(&edit.id)
            || !local_id(&edit.task_id)
            || !milestones_id(&edit.remote_task)
            || !milestones_id(&edit.remote_label)
            || [edit.base, edit.task_base]
                .iter()
                .any(|seq| !(1..=(1_i64 << 53) - 1).contains(seq))
        {
            return Err(DomainError::validation(
                "Use the existing label and linked task at their current revisions.",
            ));
        }
        if self.vault(user).await?.is_some() {
            return Err(DomainError::business_rule(
                ENCRYPTION_ON,
                "PAIRED_LABEL_UNAVAILABLE",
            ));
        }
        let mut tx = self.records.begin(user).await?;
        let rows = tx
            .lock(&[
                (Kind::Tasks, edit.task_id.clone()),
                (Kind::Labels, edit.id.clone()),
            ])
            .await?;
        let task = rows
            .iter()
            .find(|row| row.kind == Kind::Tasks && row.seq == edit.task_base)
            .and_then(|row| row.data.clone())
            .ok_or_else(unavailable)?;
        let task: Task = serde_json::from_value(task)
            .map_err(|error| DomainError::internal("paired_label.task.invalid", error))?;
        let task_link = Link {
            app: LinkApp::Milestones,
            server: edit.server.clone(),
            id: edit.remote_task,
        };
        if !task.links.contains(&task_link)
            || task.links.iter().any(|link| link.app == LinkApp::Habits)
        {
            return Err(unavailable());
        }
        // Labels that belong to a different home account are intentionally absent
        // from the same owner's transaction.
        let current = rows
            .into_iter()
            .find(|row| row.kind == Kind::Labels && row.seq == edit.base)
            .ok_or_else(unavailable)?;
        let Some(Value::Object(mut data)) = current.data else {
            return Err(unavailable());
        };
        let mut label: Label = serde_json::from_value(Value::Object(data.clone()))
            .map_err(|error| DomainError::internal("paired_label.label.invalid", error))?;
        let reference = Link {
            app: LinkApp::Milestones,
            server: edit.server,
            id: edit.remote_label,
        };
        let present = label.links.contains(&reference);
        if edit.verify_assignment && (!edit.linked || !present || !task.labels.contains(&edit.id)) {
            return Err(unavailable());
        }
        let mut sequence = current.seq;
        if present != edit.linked {
            if edit.linked {
                label.links.push(reference);
            } else {
                label.links.retain(|link| link != &reference);
            }
            label
                .check()
                .map_err(|error| DomainError::validation(error.to_string()))?;
            if label.links.is_empty() {
                data.remove("links");
            } else {
                data.insert("links".into(), json!(label.links));
            }
            let at = Timestamp::now().as_millisecond().max(current.updated_at);
            data.insert("updatedAt".into(), json!(at));
            sequence = tx
                .write(&[Write {
                    kind: Kind::Labels,
                    id: edit.id.clone(),
                    data: Some(Value::Object(data)),
                    updated_at: at,
                }])
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| {
                    DomainError::internal("paired_label.write.failed", "Missing sequence")
                })?;
        }
        tx.commit().await?;
        Ok(Synced {
            cursor: sequence,
            accepted: vec![Accepted {
                kind: Kind::Labels,
                id: edit.id,
                seq: sequence,
                revived: false,
            }],
            ..Synced::default()
        })
    }
}

/// Only the exact paired write changes a label's links. An ordinary label edit keeps the
/// confirmed ones, so a stale or partial copy cannot drop or forge a pairing.
pub(crate) fn preserve_links(
    kind: Kind,
    data: &mut Option<Value>,
    current: Option<&crate::Record>,
) {
    if kind != Kind::Labels || data.as_ref().is_some_and(crate::domains::sync::encrypted) {
        return;
    }
    let Some(Value::Object(desired)) = data else {
        return;
    };
    let confirmed = current
        .and_then(|row| row.data.as_ref())
        .and_then(|value| value.get("links"));
    if let Some(confirmed) = confirmed {
        desired.insert("links".into(), confirmed.clone());
    } else {
        desired.remove("links");
    }
}
