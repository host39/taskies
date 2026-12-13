use thiserror::Error;

/// Why a record file could not be read. Messages are safe to show to the user, next to the
/// account they came from.
#[derive(Clone, Debug, Eq, Error, PartialEq)]
#[non_exhaustive]
pub enum WebdavError {
    /// Not a Taskies record file, or one of another kind or format.
    #[error("{0}")]
    File(String),
    /// A record the apps would never make (`docs/sync.md`, "Domain Rules").
    #[error("the {kind} record is invalid: {reason}")]
    Record { kind: &'static str, reason: String },
}

impl WebdavError {
    pub fn file(message: impl Into<String>) -> Self {
        Self::File(message.into())
    }
}
