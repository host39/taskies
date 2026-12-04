//! Inputs that create or change domain objects, and the rules they follow.

mod project;
mod task;

pub use crate::commands::project::NewProject;
pub use crate::commands::task::{NewTask, TaskPatch};

/// Longest title, in characters, for tasks and projects.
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
