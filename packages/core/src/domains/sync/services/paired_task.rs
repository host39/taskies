//! Changes to a single Milestones-linked task. The envelope and transaction are shared;
//! conflict precedence and replay rules belong to each field.
mod planning;
mod text;

use jiff::Timestamp;
use serde_json::{Map, Value, json};
use std::fmt;
use taskies_domain::model::{Link, LinkApp, Task};
use uuid::{Uuid, Variant, Version};

use crate::domains::sync::services::paired_records::PairedTransaction;
use crate::domains::sync::services::paired_task::text::TextEdit;
use crate::{
    Accepted, Change, DomainError, DomainResult, Kind, MAX_ID, Reason, Rejected, SyncService,
    Synced, Write,
};

pub use planning::{PairedPlanningEdit, PlanningFields};
pub use text::{PairedNotesEdit, PairedTitleEdit};

pub struct PairedCompletionEdit {
    pub id: String,
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    pub done: bool,
}

impl fmt::Debug for PairedCompletionEdit {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedCompletionEdit")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

pub struct PairedLinkEdit {
    pub id: String,
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    pub created_at: i64,
}

impl fmt::Debug for PairedLinkEdit {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedLinkEdit")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

pub(super) fn local_id(id: &str) -> bool {
    !id.is_empty() && id.chars().count() <= MAX_ID && !id.chars().any(char::is_control)
}

pub(super) fn milestones_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|value| {
        value.get_variant() == Variant::RFC4122
            && value.get_version() == Some(Version::SortRand)
            && value.to_string() == id
    })
}

pub(super) fn linked(task: &Task, reference: &Link) -> bool {
    task.links.contains(reference) && !task.links.iter().any(|link| link.app == LinkApp::Habits)
}

pub(super) fn accepted(kind: Kind, id: String, seq: i64) -> Synced {
    Synced {
        cursor: seq,
        accepted: vec![Accepted {
            kind,
            id,
            seq,
            revived: false,
        }],
        ..Synced::default()
    }
}

pub(super) async fn write_task(
    transaction: &mut PairedTransaction,
    id: &str,
    data: Option<Value>,
    updated_at: i64,
    error_key: impl Into<String>,
) -> DomainResult<i64> {
    transaction
        .write(&[Write {
            kind: Kind::Tasks,
            id: id.to_owned(),
            data,
            updated_at,
        }])
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| DomainError::internal(error_key, "Missing task sequence"))
}

enum Field {
    Text(TextEdit),
    Planning(PlanningFields),
    Completion(bool),
    Link { created_at: i64 },
}

impl Field {
    fn validate(&self, id: &str, base: i64, remote_id: &str) -> DomainResult<()> {
        // Text mirrors also support existing links with non-UUID ids.
        if !local_id(id)
            || !(1..=(1_i64 << 53) - 1).contains(&base)
            || (!matches!(self, Self::Text(_)) && !milestones_id(remote_id))
            || matches!(self, Self::Link {created_at} if !(0..253_402_300_800_000).contains(created_at))
        {
            return Err(DomainError::validation(
                "Use the selected task and its current sync sequence.",
            ));
        }
        if let Self::Text(text) = self {
            text.validate()?;
        }
        Ok(())
    }

    fn unavailable(&self) -> &'static str {
        match self {
            Self::Text(text) => text.unavailable(),
            Self::Planning(_) => "PLANNING_SYNC_UNAVAILABLE",
            Self::Completion(_) => "COMPLETION_SYNC_UNAVAILABLE",
            Self::Link { .. } => "PAIRED_LINK_UNAVAILABLE",
        }
    }

    fn operation(&self) -> &'static str {
        match self {
            Self::Text(_) => "text",
            Self::Planning(_) => "planning",
            Self::Completion(_) => "completion",
            Self::Link { .. } => "link",
        }
    }
}

impl SyncService {
    pub async fn update_paired_title(
        &self,
        user: Uuid,
        edit: PairedTitleEdit,
    ) -> DomainResult<Synced> {
        self.edit_paired_task(
            user,
            edit.id,
            edit.base,
            edit.server,
            edit.remote_id,
            Field::Text(TextEdit::Title(edit.title)),
        )
        .await
    }

    pub async fn update_paired_notes(
        &self,
        user: Uuid,
        edit: PairedNotesEdit,
    ) -> DomainResult<Synced> {
        self.edit_paired_task(
            user,
            edit.id,
            edit.base,
            edit.server,
            edit.remote_id,
            Field::Text(TextEdit::Notes(edit.notes)),
        )
        .await
    }

    pub async fn update_paired_planning(
        &self,
        user: Uuid,
        edit: PairedPlanningEdit,
    ) -> DomainResult<Synced> {
        self.edit_paired_task(
            user,
            edit.id,
            edit.base,
            edit.server,
            edit.remote_id,
            Field::Planning(edit.fields),
        )
        .await
    }

    pub async fn update_paired_completion(
        &self,
        user: Uuid,
        edit: PairedCompletionEdit,
    ) -> DomainResult<Synced> {
        self.edit_paired_task(
            user,
            edit.id,
            edit.base,
            edit.server,
            edit.remote_id,
            Field::Completion(edit.done),
        )
        .await
    }

    pub async fn add_paired_link(&self, user: Uuid, edit: PairedLinkEdit) -> DomainResult<Synced> {
        self.edit_paired_task(
            user,
            edit.id,
            edit.base,
            edit.server,
            edit.remote_id,
            Field::Link {
                created_at: edit.created_at,
            },
        )
        .await
    }

    async fn edit_paired_task(
        &self,
        user: Uuid,
        id: String,
        base: i64,
        server: String,
        remote_id: String,
        field: Field,
    ) -> DomainResult<Synced> {
        field.validate(&id, base, &remote_id)?;
        self.paired(
            user,
            &[(Kind::Tasks, id.clone())],
            field.unavailable(),
            |mut transaction| async move {
                let mut current = transaction
                    .stored(&[(Kind::Tasks, id.clone())])
                    .await?
                    .into_iter()
                    .next()
                    .ok_or_else(|| DomainError::not_found("Task", &id))?;
                let stale = current.seq != base;
                let stored = current.clone();
                transaction.open(&mut current)?;
                // Text sync returns the authoritative record (including a tombstone) on conflict.
                if matches!(field, Field::Text(_)) && (stale || current.data.is_none()) {
                    transaction.commit().await?;
                    return Ok(Synced {
                        cursor: current.seq,
                        rejected: vec![Rejected {
                            kind: "tasks".to_owned(),
                            id,
                            reason: Reason::Conflict,
                            message: None,
                            code: None,
                            current: Some(stored),
                        }],
                        ..Synced::default()
                    });
                }
                let Some(Value::Object(mut data)) = current.data else {
                    return Err(DomainError::not_found("Task", &id));
                };
                let operation = field.operation();
                let mut task: Task =
                    serde_json::from_value(Value::Object(data.clone())).map_err(|error| {
                        DomainError::internal(format!("task.{operation}.record.invalid"), error)
                    })?;
                let reference = Link {
                    app: LinkApp::Milestones,
                    server,
                    id: remote_id,
                };
                let reciprocal = linked(&task, &reference);
                let check_record = matches!(field, Field::Planning(_) | Field::Link { .. });
                let at = Timestamp::now().as_millisecond().max(current.updated_at);
                let changed = match field {
                    Field::Text(text) => text.apply(&mut task, &mut data, reciprocal, at)?,
                    Field::Planning(fields) => {
                        if !reciprocal {
                            return Err(DomainError::business_rule(
                                "Planning sync needs the reciprocal Milestones link.",
                                "PLANNING_SYNC_UNAVAILABLE",
                            ));
                        }
                        if stale {
                            return Err(DomainError::business_rule(
                                "The Taskies task changed during planning sync.",
                                "PLANNING_SYNC_CONFLICT",
                            ));
                        }
                        planning::apply_planning(&task, fields, &mut data)?
                    }
                    Field::Completion(done) => {
                        if !reciprocal
                            || task.recurrence.is_some()
                            || transaction.has_task_children(&id).await?
                        {
                            return Err(DomainError::business_rule(
                                "Completion sync requires a linked nonrecurring leaf task.",
                                "COMPLETION_SYNC_UNAVAILABLE",
                            ));
                        }
                        if stale {
                            return Err(DomainError::business_rule(
                                "The Taskies task changed during completion sync.",
                                "COMPLETION_SYNC_CONFLICT",
                            ));
                        }
                        set_completion(&mut task, &mut data, done, at)
                    }
                    Field::Link { created_at } => {
                        add_link(&mut task, &mut data, reference, created_at, stale)?
                    }
                };
                let seq = if changed {
                    // Patch the original object so unknown fields survive the round trip.
                    data.insert("updatedAt".into(), json!(at));
                    let change = Change {
                        source_list: None,
                        kind: "tasks".to_owned(),
                        id: id.clone(),
                        base: Some(base),
                        data: Some(Value::Object(data)),
                        updated_at: at,
                    };
                    if check_record {
                        change.check().map_err(DomainError::validation)?;
                    }
                    write_task(
                        &mut transaction,
                        &id,
                        change.data,
                        at,
                        format!("task.{operation}.write.failed"),
                    )
                    .await?
                } else {
                    current.seq
                };
                transaction.commit().await?;
                Ok(accepted(Kind::Tasks, id, seq))
            },
        )
        .await
    }
}

fn set_completion(task: &mut Task, data: &mut Map<String, Value>, done: bool, at: i64) -> bool {
    if task.completed_at.is_some() == done {
        return false;
    }
    if done {
        task.complete(at);
    } else {
        task.reopen(at);
    }
    data.insert("completedAt".into(), json!(task.completed_at));
    true
}

fn add_link(
    task: &mut Task,
    data: &mut Map<String, Value>,
    reference: Link,
    created_at: i64,
    stale: bool,
) -> DomainResult<bool> {
    if task.created_at != created_at {
        return Err(DomainError::business_rule(
            "The selected Taskies task was replaced.",
            "PAIRED_LINK_CONFLICT",
        ));
    }
    if task.links.contains(&reference) {
        return Ok(false);
    }
    if stale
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
    data.insert("links".to_owned(), json!(task.links));
    Ok(true)
}
