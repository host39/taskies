//! `Task` to `VTODO` and back (the table in `docs/sync.md`).
//!
//! `read` turns a server's resource into a task; `write` merges a task into the resource it
//! came from, changing only the properties whose Taskies value differs and keeping everything
//! else (alarms, attendees, `X-` properties, other clients' parameters) byte for byte.

mod alarm;
mod fields;
mod read;
mod write;

#[cfg(test)]
mod tests;

pub use crate::mapping::alarm::display_reminders;
pub use crate::mapping::fields::{decode_priority, encode_priority};
pub use crate::mapping::read::{Remote, read};
pub use crate::mapping::write::write;

use std::collections::BTreeMap;

use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};
use taskies_domain::{Label, Reminder, Timestamp};

use crate::ical::Component;

/// What a mapping needs from the device: the project of the calendar, the user's time zone,
/// the labels that exist, and the clock.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Mapping {
    /// The Taskies project the calendar maps to.
    pub project_id: String,
    /// The user's IANA time zone (`Europe/Berlin`). Timed dues from other zones and UTC are
    /// shown in it, and new timed dues are written with it as `TZID`. Without it, times are
    /// floating.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub zone: Option<String>,
    /// Every label on the device, to turn `CATEGORIES` names into label ids and back.
    #[serde(default)]
    pub labels: Vec<Label>,
    /// Milliseconds since the epoch, for `DTSTAMP` and records made while reading.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub now: Timestamp,
    // Relative reminders explicitly edited on each pending task, keyed by its calendar UID.
    #[cfg_attr(
        feature = "ts",
        ts(optional, as = "Option<BTreeMap<String, Vec<Reminder>>>")
    )]
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub reminder_edits: BTreeMap<String, Vec<Reminder>>,
}

impl Mapping {
    pub(crate) fn time_zone(&self) -> Option<TimeZone> {
        self.zone.as_deref().and_then(crate::ical::zone)
    }
}

/// The task of a calendar object: the `VTODO` without `RECURRENCE-ID`, else the first one.
pub(crate) fn master(calendar: &Component) -> Option<usize> {
    let todos = || {
        calendar
            .components
            .iter()
            .enumerate()
            .filter(|(_, child)| child.is("VTODO"))
    };
    todos()
        .find(|(_, todo)| todo.property("RECURRENCE-ID").is_none())
        .or_else(|| todos().next())
        .map(|(index, _)| index)
}

/// How a `CATEGORIES` name matches a label: Taskies labels have no spaces, so a run of
/// whitespace becomes `-`, and case does not matter.
pub(crate) fn label_key(name: &str) -> String {
    label_name(name).to_lowercase()
}

/// The label name a category gets: trimmed, without a leading `#`, spaces as `-`.
pub(crate) fn label_name(name: &str) -> String {
    name.trim()
        .trim_start_matches('#')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
}
