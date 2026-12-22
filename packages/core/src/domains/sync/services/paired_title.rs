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

pub struct PairedNotesEdit {
    pub id: String,
    pub base: i64,
    pub notes: String,
    pub server: String,
    pub remote_id: String,
}

enum TextEdit {
    Title(String),
    Notes(String),
}

impl TextEdit {
    fn name(&self) -> &'static str {
        match self {
            Self::Title(_) => "title",
            Self::Notes(_) => "notes",
        }
    }

    fn value(&self) -> &str {
        match self {
            Self::Title(value) | Self::Notes(value) => value,
        }
    }

    fn current<'a>(&self, task: &'a Task) -> &'a str {
        match self {
            Self::Title(_) => &task.title,
            Self::Notes(_) => &task.notes,
        }
    }

    fn validate(&self) -> DomainResult<()> {
        match self {
            Self::Title(title) if title.contains('\0') => Err(DomainError::validation(
                "Remove null characters from the title.",
            )),
            Self::Notes(notes) if !representable_notes(notes) => Err(DomainError::validation(
                "Use at most 10,000 UTF-16 code units and no null characters.",
            )),
            _ => Ok(()),
        }
    }

    fn patch(&self) -> TaskPatch {
        match self {
            Self::Title(title) => TaskPatch {
                title: Some(title.clone()),
                ..Default::default()
            },
            Self::Notes(notes) => TaskPatch {
                notes: Some(notes.clone()),
                ..Default::default()
            },
        }
    }
}

fn representable_notes(text: &str) -> bool {
    !text.contains('\0') && text.encode_utf16().count() <= 10_000
}

impl SyncService {
    pub async fn update_paired_title(
        &self,
        user: Uuid,
        edit: PairedTitleEdit,
    ) -> DomainResult<Synced> {
        self.update_paired_text(
            user,
            edit.id,
            edit.base,
            edit.server,
            edit.remote_id,
            TextEdit::Title(edit.title),
        )
        .await
    }

    pub async fn update_paired_notes(
        &self,
        user: Uuid,
        edit: PairedNotesEdit,
    ) -> DomainResult<Synced> {
        self.update_paired_text(
            user,
            edit.id,
            edit.base,
            edit.server,
            edit.remote_id,
            TextEdit::Notes(edit.notes),
        )
        .await
    }

    async fn update_paired_text(
        &self,
        user: Uuid,
        id: String,
        base: i64,
        server: String,
        remote_id: String,
        change: TextEdit,
    ) -> DomainResult<Synced> {
        let field = change.name();
        let unavailable = match change {
            TextEdit::Title(_) => "TITLE_SYNC_UNAVAILABLE",
            TextEdit::Notes(_) => "NOTES_SYNC_UNAVAILABLE",
        };
        if id.is_empty()
            || id.chars().count() > MAX_ID
            || id.chars().any(char::is_control)
            || !(1..=(1_i64 << 53) - 1).contains(&base)
        {
            return Err(DomainError::validation(
                "Use the selected task and its current sync sequence.",
            ));
        }
        change.validate()?;
        if self.vault(user).await?.is_some() {
            return Err(DomainError::business_rule(
                crate::ENCRYPTION_ON,
                unavailable,
            ));
        }
        let mut transaction = self.records.begin(user).await?;
        let current = transaction
            .lock(&[(Kind::Tasks, id.clone())])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| DomainError::not_found("Task", &id))?;
        if current.seq != base || current.data.is_none() {
            let response = Synced {
                cursor: current.seq,
                accepted: vec![],
                pull: vec![],
                more: false,
                shares: None,
                rejected: vec![Rejected {
                    kind: "tasks".to_owned(),
                    id,
                    reason: Reason::Conflict,
                    message: None,
                    current: Some(current),
                }],
            };
            transaction.commit().await?;
            return Ok(response);
        }
        let Some(Value::Object(mut data)) = current.data else {
            return Err(DomainError::not_found("Task", &id));
        };
        let mut task: Task = serde_json::from_value(Value::Object(data.clone()))
            .map_err(|error| DomainError::internal("task.text.record.invalid", error))?;
        let counterpart = Link {
            app: LinkApp::Milestones,
            server,
            id: remote_id,
        };
        if !task.links.contains(&counterpart)
            || task.links.iter().any(|link| link.app == LinkApp::Habits)
        {
            return Err(DomainError::business_rule(
                format!("This Taskies task is unavailable for {field} sync."),
                unavailable,
            ));
        }
        if matches!(change, TextEdit::Notes(_)) && !representable_notes(&task.notes) {
            return Err(DomainError::business_rule(
                "The current notes cannot be mirrored unchanged.",
                unavailable,
            ));
        }
        let now = Timestamp::now().as_millisecond().max(current.updated_at);
        let mut seq = current.seq;
        if change.current(&task) != change.value() {
            task.apply(change.patch(), now)
                .map_err(|error| DomainError::validation(error.to_string()))?;
            if change.current(&task) != change.value() {
                return Err(DomainError::validation(format!(
                    "This {field} cannot be mirrored unchanged."
                )));
            }
            data.insert(field.to_owned(), json!(change.current(&task)));
            data.insert("updatedAt".to_owned(), json!(task.updated_at));
            seq = transaction
                .write(&[Write {
                    kind: Kind::Tasks,
                    id: id.clone(),
                    data: Some(Value::Object(data)),
                    updated_at: now,
                }])
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| {
                    DomainError::internal("task.text.write.failed", "Missing task sequence")
                })?;
        }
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
