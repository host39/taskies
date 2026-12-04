use serde::{Deserialize, Serialize};

use crate::filter::{GroupBy, Sort};
use crate::model::Timestamp;

/// How a list shows its tasks. Every project, label, built-in view and saved filter keeps its
/// own options (#12).
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ViewOptions {
    /// Empty means the view's natural order (manual order in projects).
    #[serde(default)]
    pub sort: Vec<Sort>,
    #[serde(default)]
    pub group: GroupBy,
    #[serde(default)]
    pub show_completed: bool,
    /// Subtasks under their parent (`false`) or as a flat list (`true`).
    #[serde(default)]
    pub flat: bool,
    #[serde(default)]
    pub compact: bool,
}

/// A named filter in the sidebar.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SavedFilter {
    pub id: String,
    pub name: String,
    /// The query in the filter language (`docs/filters.md`).
    pub query: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub order: f64,
    #[serde(default)]
    pub options: ViewOptions,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub created_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: Timestamp,
}
