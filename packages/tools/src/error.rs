//! Tool errors: what a tool answers when it cannot run.

/// A tool failure. Messages are human-readable, so a client can show them to the model;
/// only [`ToolError::Internal`] carries a dotted key, for logs.
#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
#[non_exhaustive]
pub enum ToolError {
    /// An argument failed validation; `field` names it in camelCase when one is to blame.
    #[error("{message}")]
    Validation {
        message: String,
        field: Option<String>,
    },

    /// A record the caller named does not exist.
    #[error("{entity} with id '{id}' not found")]
    NotFound { entity: String, id: String },

    /// A rule refused the call; `code` is its machine-readable name.
    #[error("{message}")]
    Rule { message: String, code: String },

    /// A failure that is no fault of the caller. `key` is a dotted log key, never shown to
    /// clients; `detail` says what went wrong.
    #[error("{key}")]
    Internal { key: String, detail: String },
}

impl ToolError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self::Validation {
            message: message.into(),
            field: None,
        }
    }

    pub fn not_found(entity: impl Into<String>, id: impl Into<String>) -> Self {
        Self::NotFound {
            entity: entity.into(),
            id: id.into(),
        }
    }

    pub fn rule(message: impl Into<String>, code: impl Into<String>) -> Self {
        Self::Rule {
            message: message.into(),
            code: code.into(),
        }
    }

    pub fn internal(key: impl Into<String>, detail: impl ToString) -> Self {
        Self::Internal {
            key: key.into(),
            detail: detail.to_string(),
        }
    }

    /// Sets the failing field on a [`ToolError::Validation`]; other variants are unchanged.
    #[must_use]
    pub fn with_field(mut self, name: impl Into<String>) -> Self {
        if let Self::Validation { field, .. } = &mut self {
            *field = Some(name.into());
        }
        self
    }
}

/// A task rule that rejected an input becomes a validation error with the same message.
impl From<taskies_domain::DomainError> for ToolError {
    fn from(error: taskies_domain::DomainError) -> Self {
        match error {
            taskies_domain::DomainError::Invalid { field, message } => {
                Self::validation(format!("{field}: {message}.")).with_field(field)
            }
            other => Self::validation(other.to_string()),
        }
    }
}
