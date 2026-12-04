use serde::{Deserialize, Serialize};

use crate::commands::clean_title;
use crate::error::DomainError;
use crate::model::{Due, Task, Timestamp};

/// Longest notes, in characters.
pub const MAX_NOTES: usize = 100_000;

/// What a user enters to create a task.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewTask {
    pub project_id: String,
    pub title: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub due: Option<Due>,
    #[serde(default)]
    pub order: f64,
}

/// A change to a task. Absent fields stay as they are; `due: null` clears the due date.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TaskPatch {
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    /// Outer `None`: unchanged. `Some(None)`: cleared.
    #[cfg_attr(feature = "ts", ts(optional = nullable, as = "Option<Due>"))]
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        with = "crate::commands::task::double_option"
    )]
    pub due: Option<Option<Due>>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<f64>,
}

fn clean_notes(value: &str) -> Result<String, DomainError> {
    if value.chars().count() > MAX_NOTES {
        return Err(DomainError::invalid(
            "notes",
            format!("must be at most {MAX_NOTES} characters"),
        ));
    }
    Ok(value.to_owned())
}

fn check_project(value: &str) -> Result<String, DomainError> {
    if value.trim().is_empty() {
        return Err(DomainError::invalid("projectId", "must not be empty"));
    }
    Ok(value.to_owned())
}

impl NewTask {
    pub fn create(self, id: String, now: Timestamp) -> Result<Task, DomainError> {
        Ok(Task {
            id,
            project_id: check_project(&self.project_id)?,
            title: clean_title("title", &self.title)?,
            notes: clean_notes(&self.notes)?,
            due: self.due,
            completed_at: None,
            order: self.order,
            created_at: now,
            updated_at: now,
        })
    }
}

impl Task {
    /// Applies a patch, all or nothing: on an error the task is unchanged.
    pub fn apply(&mut self, patch: TaskPatch, now: Timestamp) -> Result<(), DomainError> {
        let mut next = self.clone();
        if let Some(project_id) = patch.project_id {
            next.project_id = check_project(&project_id)?;
        }
        if let Some(title) = patch.title {
            next.title = clean_title("title", &title)?;
        }
        if let Some(notes) = patch.notes {
            next.notes = clean_notes(&notes)?;
        }
        if let Some(due) = patch.due {
            next.due = due;
        }
        if let Some(order) = patch.order {
            next.order = order;
        }
        next.updated_at = now;
        *self = next;
        Ok(())
    }

    pub fn complete(&mut self, now: Timestamp) {
        if self.completed_at.is_none() {
            self.completed_at = Some(now);
            self.updated_at = now;
        }
    }

    pub fn reopen(&mut self, now: Timestamp) {
        if self.completed_at.is_some() {
            self.completed_at = None;
            self.updated_at = now;
        }
    }
}

/// Serde helper that tells an absent field (`None`) from an explicit `null` (`Some(None)`).
pub(crate) mod double_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<T: Serialize, S: Serializer>(
        value: &Option<Option<T>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match value {
            Some(inner) => inner.serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(deserializer).map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::civil::date;

    fn task() -> Task {
        NewTask {
            project_id: "inbox".to_owned(),
            title: "Buy milk".to_owned(),
            ..NewTask::default()
        }
        .create("t1".to_owned(), 100)
        .expect("valid")
    }

    #[test]
    fn creates_an_open_task() {
        let task = task();
        assert_eq!(task.title, "Buy milk");
        assert!(!task.is_completed());
        assert_eq!((task.created_at, task.updated_at), (100, 100));
    }

    #[test]
    fn rejects_a_blank_title() {
        let input = NewTask {
            project_id: "inbox".to_owned(),
            title: "   ".to_owned(),
            ..NewTask::default()
        };
        assert_eq!(
            input.create("t1".to_owned(), 1),
            Err(DomainError::invalid("title", "must not be empty"))
        );
    }

    #[test]
    fn complete_and_reopen_keep_the_first_completion_time() {
        let mut task = task();
        task.complete(200);
        task.complete(300);
        assert_eq!(task.completed_at, Some(200));
        task.reopen(400);
        assert_eq!(task.completed_at, None);
        assert_eq!(task.updated_at, 400);
    }

    #[test]
    fn patch_is_all_or_nothing() {
        let mut task = task();
        let patch = TaskPatch {
            notes: Some("2 litres".to_owned()),
            title: Some(String::new()),
            ..TaskPatch::default()
        };
        assert!(task.apply(patch, 200).is_err());
        assert_eq!(task.notes, "");
        assert_eq!(task.updated_at, 100);
    }

    #[test]
    fn patch_tells_absent_due_from_null() {
        let mut task = task();
        let set: TaskPatch =
            serde_json::from_str(r#"{"due":{"date":"2026-12-24"}}"#).expect("parses");
        task.apply(set, 200).expect("valid");
        assert_eq!(task.due, Some(Due::day(date(2026, 12, 24))));

        let untouched: TaskPatch = serde_json::from_str(r#"{"title":"Milk"}"#).expect("parses");
        task.apply(untouched, 300).expect("valid");
        assert!(task.due.is_some());

        let cleared: TaskPatch = serde_json::from_str(r#"{"due":null}"#).expect("parses");
        task.apply(cleared, 400).expect("valid");
        assert_eq!(task.due, None);
    }

    #[test]
    fn loads_tasks_stored_without_optional_fields() {
        let json = r#"{"id":"t1","projectId":"p","title":"Old","createdAt":1,"updatedAt":1}"#;
        let task: Task = serde_json::from_str(json).expect("parses");
        assert_eq!(task.notes, "");
        assert_eq!(task.due, None);
    }
}
