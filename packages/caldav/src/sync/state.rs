use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::dav::canonical;

/// What the device knows about one calendar: its change markers and, for each resource, the
/// ETag, the task, and the iCalendar text last read or written (the base `write` merges into,
/// so other clients' properties survive).
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    /// The calendar's href, canonical (`crate::dav::canonical`).
    pub href: String,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_token: Option<String>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ctag: Option<String>,
    /// Resources by canonical href.
    #[serde(default)]
    pub items: BTreeMap<String, SyncItem>,
}

/// One resource of a calendar.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SyncItem {
    /// Empty when the server did not return one after an upload.
    pub etag: String,
    /// Empty when the resource could not be read as a task.
    pub task_id: String,
    pub ics: String,
    /// An `RRULE` Taskies cannot follow, shown read-only (`Remote::rule`).
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<String>,
}

impl SyncState {
    pub fn new(href: &str) -> Self {
        Self {
            href: canonical(href),
            ..Self::default()
        }
    }

    /// True when the calendar may have changed since the last sync: its `sync-token` or
    /// `getctag` differs from the stored one, or neither is known.
    pub fn is_stale(&self, ctag: Option<&str>, sync_token: Option<&str>) -> bool {
        match (sync_token, &self.sync_token, ctag, &self.ctag) {
            (Some(token), Some(stored), _, _) => token != stored,
            (_, _, Some(ctag), Some(stored)) => ctag != stored,
            _ => true,
        }
    }

    /// The href and item of a task.
    pub fn find(&self, task_id: &str) -> Option<(&String, &SyncItem)> {
        self.items.iter().find(|(_, item)| item.task_id == task_id)
    }
}
