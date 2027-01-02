use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use taskies_domain::sync::DEVICE_SETTINGS;
use taskies_domain::{
    Attachment, Label, Project, SavedFilter, Section, Task, TimeEntry, Timestamp, ViewOptions,
};

use crate::report::{Mode, Tally};

/// Display options of one list (`today`, `project:<id>`, `label:<id>`, `filter:<id>`).
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ViewSetting {
    pub id: String,
    #[serde(default)]
    pub order: f64,
    #[serde(default)]
    pub options: ViewOptions,
}

/// A row of a collection: it has an id, and usually the time it last changed.
pub trait Record: Clone + PartialEq {
    fn id(&self) -> &str;
    /// When the row last changed; `None` for rows that do not track it.
    fn updated(&self) -> Option<Timestamp>;
}

macro_rules! timestamped {
    ($($kind:ty),*) => {
        $(
            impl Record for $kind {
                fn id(&self) -> &str {
                    &self.id
                }

                fn updated(&self) -> Option<Timestamp> {
                    Some(self.updated_at)
                }
            }
        )*
    };
}

timestamped!(
    Project,
    Section,
    Label,
    Task,
    SavedFilter,
    TimeEntry,
    Attachment
);

impl Record for ViewSetting {
    fn id(&self) -> &str {
        &self.id
    }

    fn updated(&self) -> Option<Timestamp> {
        None
    }
}

/// Rows of a collection this version does not know: any JSON object with a string `id`.
impl Record for Value {
    fn id(&self) -> &str {
        self.get("id").and_then(Self::as_str).unwrap_or_default()
    }

    fn updated(&self) -> Option<Timestamp> {
        self.get("updatedAt").and_then(Self::as_i64)
    }
}

/// What one change does to a collection: rows to store (insert or replace) and ids to delete.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct Rows<T> {
    pub put: Vec<T>,
    pub delete: Vec<String>,
}

impl<T> Default for Rows<T> {
    fn default() -> Self {
        Self {
            put: Vec::new(),
            delete: Vec::new(),
        }
    }
}

impl<T> Rows<T> {
    pub fn is_empty(&self) -> bool {
        self.put.is_empty() && self.delete.is_empty()
    }
}

/// Number of rows in each collection, by collection name.
pub type Counts = BTreeMap<String, usize>;

/// Keeps the first row for each id; returns the rows and how many duplicates were dropped.
pub(crate) fn unique<T: Record>(rows: &[T]) -> (Vec<T>, usize) {
    let mut seen = HashSet::new();
    let kept: Vec<T> = rows
        .iter()
        .filter(|row| seen.insert(row.id().to_owned()))
        .cloned()
        .collect();
    let dropped = rows.len() - kept.len();
    (kept, dropped)
}

/// Combines a collection from a backup with the current one.
///
/// Replace: the backup's rows are the result. Merge: rows are matched by id; a row only in the
/// backup is added, and a row in both is replaced only when the backup's `updatedAt` is newer
/// (rows without `updatedAt` keep the current version).
pub(crate) fn combine<T: Record>(backup: &[T], current: &[T], mode: Mode) -> (Vec<T>, Tally) {
    let mut tally = Tally::default();
    let by_id: BTreeMap<&str, &T> = current.iter().map(|row| (row.id(), row)).collect();
    match mode {
        Mode::Replace => {
            let ids: HashSet<&str> = backup.iter().map(Record::id).collect();
            for row in backup {
                match by_id.get(row.id()) {
                    None => tally.added += 1,
                    Some(existing) if *existing == row => tally.skipped += 1,
                    Some(_) => tally.updated += 1,
                }
            }
            tally.removed = current.iter().filter(|row| !ids.contains(row.id())).count();
            (backup.to_vec(), tally)
        }
        Mode::Merge => {
            let mut result: Vec<T> = current.to_vec();
            let index: BTreeMap<String, usize> = current
                .iter()
                .enumerate()
                .map(|(position, row)| (row.id().to_owned(), position))
                .collect();
            for row in backup {
                match index.get(row.id()) {
                    None => {
                        tally.added += 1;
                        result.push(row.clone());
                    }
                    Some(&position) => {
                        let existing = &result[position];
                        let newer = match (row.updated(), existing.updated()) {
                            (Some(theirs), Some(ours)) => theirs > ours,
                            _ => false,
                        };
                        if newer && existing != row {
                            tally.updated += 1;
                            result[position] = row.clone();
                        } else {
                            tally.skipped += 1;
                        }
                    }
                }
            }
            (result, tally)
        }
    }
}

/// Store kinds that never leave the device (`docs/sync.md`, "Accounts"): sync accounts, their
/// credentials, the outbox and per-record sync state. Backups leave them out.
pub const DEVICE_ONLY: [&str; 4] = ["accounts", "secrets", "outbox", "meta"];

/// The same device-only fields as `Data::portable`, for snapshots that preserve raw rows.
pub(crate) fn strip_device_fields(records: &mut Value) {
    if let Some(collections) = records.as_object_mut() {
        for name in DEVICE_ONLY {
            collections.remove(name);
        }
        if let Some(projects) = collections
            .get_mut("projects")
            .and_then(Value::as_array_mut)
        {
            for project in projects.iter_mut().filter_map(Value::as_object_mut) {
                project.remove("account");
            }
        }
        if let Some(settings) = collections
            .get_mut("settings")
            .and_then(Value::as_array_mut)
        {
            strip_device_settings(settings);
        }
    }
}

fn strip_device_settings(rows: &mut [Value]) {
    for row in rows.iter_mut().filter_map(Value::as_object_mut) {
        for field in DEVICE_SETTINGS {
            row.remove(field);
        }
    }
}

impl Data {
    /// Drops what only means something on this device: the device-only collections, and each
    /// project's sync account (an id of an account on this device).
    pub fn portable(&self) -> Self {
        let mut data = self.clone();
        data.other
            .retain(|name, _| !DEVICE_ONLY.contains(&name.as_str()));
        for project in &mut data.projects {
            project.account = None;
        }
        if let Some(settings) = data.other.get_mut("settings") {
            strip_device_settings(settings);
        }
        data
    }

    /// Gives each project the sync account it has on this device (`current`), or none: a
    /// restore never moves a project between accounts, and an account id from another device
    /// means nothing here.
    pub fn keep_accounts(&mut self, current: &Self) {
        let accounts: HashMap<&str, Option<&String>> = current
            .projects
            .iter()
            .map(|project| (project.id.as_str(), project.account.as_ref()))
            .collect();
        for project in &mut self.projects {
            project.account = accounts
                .get(project.id.as_str())
                .copied()
                .flatten()
                .cloned();
        }
    }

    pub(crate) fn keep_device_settings(&mut self, current: &Self) -> bool {
        let Some(device) = current
            .other
            .get("settings")
            .and_then(|rows| rows.iter().find(|row| row["id"] == "settings"))
        else {
            return false;
        };
        let fields: Vec<_> = DEVICE_SETTINGS
            .iter()
            .filter_map(|&field| device.get(field).map(|value| (field, value)))
            .collect();
        if fields.is_empty() {
            return false;
        }
        let rows = self.other.entry("settings".into()).or_default();
        let position = rows.iter().position(|row| row["id"] == "settings");
        let index = position.unwrap_or_else(|| {
            rows.push(serde_json::json!({"id": "settings", "order": 0, "defaults": {}}));
            rows.len() - 1
        });
        for (field, value) in fields {
            rows[index][field] = value.clone();
        }
        position.is_none()
    }
}

/// The rows of `next` that are new or differ from `current`, and the ids it no longer has.
pub(crate) fn diff<T: Record>(current: &[T], next: &[T]) -> Rows<T> {
    let before: BTreeMap<&str, &T> = current.iter().map(|row| (row.id(), row)).collect();
    let after: HashSet<&str> = next.iter().map(Record::id).collect();
    Rows {
        put: next
            .iter()
            .filter(|row| before.get(row.id()) != Some(row))
            .cloned()
            .collect(),
        delete: current
            .iter()
            .filter(|row| !after.contains(row.id()))
            .map(|row| row.id().to_owned())
            .collect(),
    }
}

/// A collection's name as `data.json` spells it: `time_entries` becomes `timeEntries`.
fn camel(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut upper = false;
    for c in name.chars() {
        if c == '_' {
            upper = true;
        } else if upper {
            out.push(c.to_ascii_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

/// Declares every collection once. Adding a collection to backups is one line here (plus a
/// `Record` implementation for a new row type).
macro_rules! collections {
    ($($name:ident: $kind:ty),* $(,)?) => {
        /// Everything a backup holds (`data.json`), one list per collection. Collections this
        /// version does not know are kept in `other` and still exported and imported.
        #[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
        #[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
        #[serde(rename_all = "camelCase")]
        pub struct Data {
            $(
                #[serde(default)]
                pub $name: Vec<$kind>,
            )*
            #[cfg_attr(feature = "ts", ts(skip))]
            #[serde(flatten)]
            pub other: BTreeMap<String, Vec<Value>>,
        }

        /// One atomic store write: rows to put and ids to delete in each collection.
        #[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
        #[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
        #[serde(rename_all = "camelCase")]
        pub struct Change {
            $(
                #[serde(default)]
                pub $name: Rows<$kind>,
            )*
            #[cfg_attr(feature = "ts", ts(skip))]
            #[serde(flatten)]
            pub other: BTreeMap<String, Rows<Value>>,
        }

        impl Data {
            /// Rows in each collection.
            pub fn counts(&self) -> Counts {
                let mut counts = Counts::new();
                $(counts.insert(camel(stringify!($name)), self.$name.len());)*
                for (name, rows) in &self.other {
                    counts.insert(name.clone(), rows.len());
                }
                counts
            }

            /// Drops rows that repeat an id, keeping the first; returns the collections that
            /// had any, with how many were dropped.
            pub(crate) fn dedupe(&mut self) -> Vec<(String, usize)> {
                let mut dropped = Vec::new();
                $(
                    let (rows, count) = unique(&self.$name);
                    self.$name = rows;
                    if count > 0 {
                        dropped.push((camel(stringify!($name)), count));
                    }
                )*
                for (name, rows) in &mut self.other {
                    let (kept, count) = unique(rows);
                    *rows = kept;
                    if count > 0 {
                        dropped.push((name.clone(), count));
                    }
                }
                dropped
            }

            /// Combines every collection of a backup with the current data.
            pub(crate) fn combine(
                backup: &Data,
                current: &Data,
                mode: Mode,
            ) -> (Data, BTreeMap<String, Tally>) {
                let mut result = Data::default();
                let mut tallies = BTreeMap::new();
                $(
                    let (rows, tally) = combine(&backup.$name, &current.$name, mode);
                    result.$name = rows;
                    tallies.insert(camel(stringify!($name)), tally);
                )*
                let names: std::collections::BTreeSet<&String> =
                    backup.other.keys().chain(current.other.keys()).collect();
                for name in names {
                    let empty = Vec::new();
                    let theirs = backup.other.get(name).unwrap_or(&empty);
                    let ours = current.other.get(name).unwrap_or(&empty);
                    let (rows, tally) = combine(theirs, ours, mode);
                    result.other.insert(name.clone(), rows);
                    tallies.insert(name.clone(), tally);
                }
                (result, tallies)
            }

            /// The change that turns `current` into `next`.
            pub(crate) fn diff(current: &Data, next: &Data) -> Change {
                let mut change = Change::default();
                $(change.$name = diff(&current.$name, &next.$name);)*
                let names: std::collections::BTreeSet<&String> =
                    next.other.keys().chain(current.other.keys()).collect();
                for name in names {
                    let empty = Vec::new();
                    let before = current.other.get(name).unwrap_or(&empty);
                    let after = next.other.get(name).unwrap_or(&empty);
                    let rows = diff(before, after);
                    if !rows.is_empty() {
                        change.other.insert(name.clone(), rows);
                    }
                }
                change
            }
        }
    };
}

collections! {
    projects: Project,
    sections: Section,
    labels: Label,
    tasks: Task,
    filters: SavedFilter,
    views: ViewSetting,
    time_entries: TimeEntry,
    attachments: Attachment,
}
