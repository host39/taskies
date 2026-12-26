use serde_json::{Map, Value, json};
use std::fmt;
use taskies_domain::{commands::TaskPatch, model::Task};

use crate::{DomainError, DomainResult};

pub struct PairedTitleEdit {
    pub id: String,
    pub base: i64,
    pub title: String,
    pub server: String,
    pub remote_id: String,
}

impl fmt::Debug for PairedTitleEdit {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedTitleEdit")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

pub struct PairedNotesEdit {
    pub id: String,
    pub base: i64,
    pub notes: String,
    pub server: String,
    pub remote_id: String,
}

impl fmt::Debug for PairedNotesEdit {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairedNotesEdit")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

pub(super) enum TextEdit {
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

    pub(super) fn validate(&self) -> DomainResult<()> {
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

impl TextEdit {
    pub(super) fn unavailable(&self) -> &'static str {
        match self {
            Self::Title(_) => "TITLE_SYNC_UNAVAILABLE",
            Self::Notes(_) => "NOTES_SYNC_UNAVAILABLE",
        }
    }

    pub(super) fn apply(
        &self,
        task: &mut Task,
        data: &mut Map<String, Value>,
        linked: bool,
        at: i64,
    ) -> DomainResult<bool> {
        let field = self.name();
        if !linked {
            return Err(DomainError::business_rule(
                format!("This Taskies task is unavailable for {field} sync."),
                self.unavailable(),
            ));
        }
        if matches!(self, Self::Notes(_)) && !representable_notes(&task.notes) {
            return Err(DomainError::business_rule(
                "The current notes cannot be mirrored unchanged.",
                self.unavailable(),
            ));
        }
        if self.current(task) == self.value() {
            return Ok(false);
        }
        task.apply(self.patch(), at)
            .map_err(|error| DomainError::validation(error.to_string()))?;
        if self.current(task) != self.value() {
            return Err(DomainError::validation(format!(
                "This {field} cannot be mirrored unchanged."
            )));
        }
        data.insert(field.to_owned(), json!(self.current(task)));
        Ok(true)
    }
}
