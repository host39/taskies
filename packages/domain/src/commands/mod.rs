//! Inputs that create or change domain objects, and the rules they follow.

mod label;
mod project;
mod task;
mod view;

pub use crate::commands::label::{NewLabel, NewSection};
pub use crate::commands::project::{NewProject, ProjectPatch};
pub use crate::commands::task::{MAX_ESTIMATE, MAX_NOTES, NewTask, TaskPatch};
pub(crate) use crate::commands::task::{check_project, clean_reminders};
pub use crate::commands::view::FilterInput;

pub(crate) fn check_source_id(id: &str) -> Result<(), crate::DomainError> {
    if id.trim().is_empty() || id.chars().count() > 200 || id.chars().any(char::is_control) {
        return Err(crate::DomainError::invalid(
            "sourceId",
            "invalid original identity",
        ));
    }
    Ok(())
}

/// Maximum characters in a task title or a project, section, label, or filter name.
pub const MAX_TITLE: usize = 500;

/// Trims a title and checks that it is not empty and not too long.
pub(crate) fn clean_title(field: &'static str, value: &str) -> Result<String, crate::DomainError> {
    let title = value.trim();
    if title.is_empty() {
        return Err(crate::DomainError::invalid(field, "must not be empty"));
    }
    if title.chars().count() > MAX_TITLE {
        return Err(crate::DomainError::invalid(
            field,
            format!("must be at most {MAX_TITLE} characters"),
        ));
    }
    Ok(title.to_owned())
}

/// A title safe to display for a calendar task whose original text may be missing or too long.
pub fn calendar_title(value: &str) -> String {
    let title = value.trim();
    if title.is_empty() {
        return "Untitled Task".to_owned();
    }
    let mut shortened: String = title.chars().take(MAX_TITLE).collect();
    shortened.truncate(shortened.trim_end().len());
    shortened
}

/// Colour names the apps know how to draw. Empty means the default colour.
pub const COLORS: [&str; 12] = [
    "red", "orange", "yellow", "olive", "green", "teal", "sky", "blue", "violet", "grape",
    "magenta", "grey",
];

pub(crate) fn clean_color(value: &str) -> Result<String, crate::DomainError> {
    if value.is_empty() || COLORS.contains(&value) {
        Ok(value.to_owned())
    } else {
        Err(crate::DomainError::invalid(
            "color",
            format!("must be one of {}", COLORS.join(", ")),
        ))
    }
}

/// Serde helper that tells an absent field (`None`) from an explicit `null` (`Some(None)`).
pub(crate) mod double_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    #[expect(
        clippy::ref_option,
        reason = "Serde passes a reference to the complete field"
    )]
    pub(crate) fn serialize<T: Serialize, S: Serializer>(
        value: &Option<Option<T>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match value {
            Some(inner) => inner.serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub(crate) fn deserialize<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(deserializer).map(Some)
    }
}
