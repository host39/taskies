use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::dav::canonical;
use crate::ical::{Component, parse, print};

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

/// Only the master task's alarms changed. Compare the wire resources, not mapped tasks:
/// mapping would hide another client's properties and unrelated components.
pub(super) fn alarms_only(previous: Option<&SyncItem>, id: &str, data: &str) -> bool {
    let Some(item) = previous.filter(|item| item.task_id == id && !id.is_empty()) else {
        return false;
    };
    let (Some((before, old)), Some((now, new))) =
        (split_alarms(&item.ics, id), split_alarms(data, id))
    else {
        return false;
    };
    old != new && before == now
}

fn split_alarms(data: &str, id: &str) -> Option<(Component, Vec<String>)> {
    let mut calendar = parse(data).ok()?;
    if !calendar.is("VCALENDAR") {
        return None;
    }
    let mut masters = calendar
        .components
        .iter_mut()
        .filter(|child| child.is("VTODO") && child.property("RECURRENCE-ID").is_none());
    let todo = masters.next()?;
    if masters.next().is_some()
        || todo.text("UID").as_deref() != Some(id)
        || todo.properties.iter().filter(|p| p.is("UID")).count() != 1
    {
        return None;
    }
    todo.properties
        .retain(|p| !p.is("LAST-MODIFIED") && !p.is("DTSTAMP") && !p.is("SEQUENCE"));
    let mut alarms = Vec::new();
    todo.components.retain(|child| {
        if !child.is("VALARM") {
            return true;
        }
        // Fold changes and alarm ordering alone do not count as a new alarm.
        alarms.push(print(child).replace("\r\n ", "").replace("\r\n\t", ""));
        false
    });
    alarms.sort_unstable();
    Some((calendar, alarms))
}
