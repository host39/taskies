use serde::{Deserialize, Serialize};

use crate::model::Timestamp;

/// A list of tasks. Every task belongs to exactly one project; the Inbox is a project too.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    /// True for the one project new tasks go to when no other is chosen. It cannot be deleted.
    #[serde(default)]
    pub inbox: bool,
    /// Position in the sidebar, ascending.
    #[serde(default)]
    pub order: f64,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub created_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: Timestamp,
}
