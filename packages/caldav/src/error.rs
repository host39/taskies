use thiserror::Error;

/// Why CalDAV data could not be read. Messages are safe to show to the user, next to the
/// account or the resource they came from.
#[derive(Clone, Debug, Eq, Error, PartialEq)]
#[non_exhaustive]
pub enum CaldavError {
    /// The iCalendar text is malformed.
    #[error("calendar data: {0}")]
    Calendar(String),
    /// The WebDAV XML response is malformed.
    #[error("server response: {0}")]
    Xml(String),
    /// A calendar multiget did not provide a conclusive answer for every requested resource.
    #[error("The CalDAV server returned an incomplete calendar update. Sync will retry.")]
    IncompleteMultiget,
}

impl CaldavError {
    pub fn calendar(message: impl Into<String>) -> Self {
        Self::Calendar(message.into())
    }

    pub fn xml(message: impl Into<String>) -> Self {
        Self::Xml(message.into())
    }
}
