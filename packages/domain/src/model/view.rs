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
    /// A list or a board of columns (#16).
    #[serde(default)]
    pub layout: Layout,
    /// How the board groups its columns, and which are collapsed.
    #[serde(default)]
    pub board: BoardOptions,
}

/// How a view lays out its tasks.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum Layout {
    #[default]
    List,
    Board,
}

/// What the columns of a board are (`crate::board`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum Columns {
    /// The project's sections, after "No Section" (projects only).
    #[default]
    Section,
    /// p1 to p4.
    Priority,
    /// One column per label, then "No Label".
    Label,
    /// Overdue, today, this week, later, no date.
    Due,
}

/// A board's own options.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct BoardOptions {
    #[serde(default)]
    pub columns: Columns,
    /// Keys of the collapsed columns.
    #[serde(default)]
    pub collapsed: Vec<String>,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn board_options_round_trip() {
        let options = ViewOptions {
            layout: Layout::Board,
            board: BoardOptions {
                columns: Columns::Due,
                collapsed: vec!["later".to_owned()],
            },
            ..ViewOptions::default()
        };
        let json = serde_json::to_value(&options).expect("serializes");
        assert_eq!(json["layout"], "board");
        assert_eq!(json["board"]["columns"], "due");
        let back: ViewOptions = serde_json::from_value(json).expect("parses");
        assert_eq!(back, options);
    }
}
