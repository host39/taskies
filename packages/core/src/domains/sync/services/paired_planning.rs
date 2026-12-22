use jiff::{Timestamp, civil::Date};
use serde_json::{Value, json};
use taskies_domain::model::{Due, Link, LinkApp, Task};
use uuid::{Uuid, Variant, Version};

use crate::{
    Accepted, Change, DomainError, DomainResult, ENCRYPTION_ON, Kind, MAX_ID, SyncService, Synced,
    Write,
};

pub enum PlanningFields {
    Schedule {
        start: Option<String>,
        due: Option<String>,
    },
    Priority(u8),
}

pub struct PairedPlanningEdit {
    pub id: String,
    pub base: i64,
    pub server: String,
    pub remote_id: String,
    pub fields: PlanningFields,
}

impl SyncService {
    pub async fn update_paired_planning(
        &self,
        user: Uuid,
        edit: PairedPlanningEdit,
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
                "PLANNING_SYNC_UNAVAILABLE",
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
        let task: Task = serde_json::from_value(Value::Object(data.clone()))
            .map_err(|error| DomainError::internal("task.planning.record.invalid", error))?;
        let reference = Link {
            app: LinkApp::Milestones,
            server: edit.server,
            id: edit.remote_id,
        };
        if !task.links.contains(&reference)
            || task.links.iter().any(|link| link.app == LinkApp::Habits)
        {
            return Err(unavailable(
                "Planning sync needs the reciprocal Milestones link.",
            ));
        }
        if current.seq != edit.base {
            return Err(DomainError::business_rule(
                "The Taskies task changed during planning sync.",
                "PLANNING_SYNC_CONFLICT",
            ));
        }

        let mut seq = current.seq;
        if apply_planning(&task, edit.fields, &mut data)? {
            let at = Timestamp::now().as_millisecond().max(current.updated_at);
            data.insert("updatedAt".to_owned(), json!(at));
            let change = Change {
                kind: "tasks".to_owned(),
                id: edit.id.clone(),
                data: Some(Value::Object(data)),
                updated_at: at,
                base: Some(edit.base),
            };
            change.check().map_err(DomainError::validation)?;
            seq = transaction
                .write(&[Write {
                    kind: Kind::Tasks,
                    id: edit.id.clone(),
                    data: change.data,
                    updated_at: at,
                }])
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| {
                    DomainError::internal("task.planning.write.failed", "Missing task sequence")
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
            rejected: vec![],
            pull: vec![],
            more: false,
            shares: None,
        })
    }
}

fn apply_planning(
    task: &Task,
    fields: PlanningFields,
    data: &mut serde_json::Map<String, Value>,
) -> DomainResult<bool> {
    match fields {
        PlanningFields::Priority(priority) => {
            if !(1..=3).contains(&priority) || !(1..=3).contains(&task.priority) {
                return Err(unavailable("No Priority stays in Taskies."));
            }
            if task.priority == priority {
                return Ok(false);
            }
            data.insert("priority".into(), json!(priority));
        }
        PlanningFields::Schedule { start, due } => {
            if task.recurrence.is_some()
                || [task.start, task.due]
                    .into_iter()
                    .flatten()
                    .any(|date| date.time.is_some())
            {
                return Err(unavailable("Timed or recurring dates stay in Taskies."));
            }
            let start = start.as_deref().map(date).transpose()?;
            let due = due.as_deref().map(date).transpose()?;
            if matches!((start, due), (Some(start), Some(due)) if start > due) {
                return Err(DomainError::validation(
                    "The start date must be on or before the due date.",
                ));
            }
            if start == task.start && due == task.due {
                return Ok(false);
            }
            data.insert("start".into(), json!(start));
            data.insert("due".into(), json!(due));
        }
    }
    Ok(true)
}

fn date(raw: &str) -> DomainResult<Due> {
    let bad =
        || DomainError::validation("Use date-only planning values in years 0001 through 9999.");
    let date = raw.parse::<Date>().map_err(|_| bad())?;
    if !(1..=9999).contains(&date.year()) || raw != date.to_string() {
        return Err(bad());
    }
    Ok(Due::day(date))
}

fn unavailable(message: &str) -> DomainError {
    DomainError::business_rule(message, "PLANNING_SYNC_UNAVAILABLE")
}
