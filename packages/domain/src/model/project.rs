use serde::{Deserialize, Serialize};

use crate::defaults::TaskDefaults;
use crate::model::{Link, Timestamp};

/// A list of tasks. Every task belongs to exactly one project; the Inbox is a project too.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    /// Parent project for a sub-project.
    #[serde(default)]
    pub parent_id: Option<String>,
    /// A colour name from the app palette (for example `red`, `blue`); empty for the default.
    #[serde(default)]
    pub color: String,
    /// True for the one project new tasks go to when no other is chosen. It cannot be deleted.
    #[serde(default)]
    pub inbox: bool,
    /// Defaults for tasks added to this project; they override the global ones. Changing them
    /// never changes existing tasks.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defaults: Option<TaskDefaults>,
    /// The sync account the project belongs to (`docs/sync.md`); none for a local project.
    /// Sub-projects follow their top-level project (`crate::sync::account`).
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// Position in the sidebar, ascending.
    #[serde(default)]
    pub order: f64,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub created_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    // Optional references. Connections and sessions stay on the device.
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<Link>>"))]
    #[serde(
        default,
        with = "crate::model::link",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub links: Vec<Link>,
}
