use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::data::Change;

/// How an import treats the data already there.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    /// Keep current data; add what is new and take a row from the backup only when its
    /// `updatedAt` is newer.
    #[default]
    Merge,
    /// Replace everything with the backup.
    Replace,
}

/// What an import does to one collection.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    /// Rows only in the backup.
    pub added: usize,
    /// Rows in both that take the backup's version.
    pub updated: usize,
    /// Backup rows that change nothing: identical, or older than the current row when merging.
    pub skipped: usize,
    /// Current rows that a replace removes.
    pub removed: usize,
}

/// The outcome of planning an import: the counts per collection and anything that was repaired.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub mode: Mode,
    /// Per collection name.
    pub collections: BTreeMap<String, Tally>,
    /// Problems found in the backup and how they were fixed, for the user.
    pub warnings: Vec<String>,
}

/// An import ready to apply: one change for one store transaction, and its report.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub change: Change,
    pub report: Report,
}
