use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use taskies_domain::{Project, Timestamp};

use crate::archive::Reader;
use crate::crypto;
use crate::data::Data;
use crate::error::BackupError;
use crate::export::{DATA_PATH, MANIFEST_PATH};
use crate::json;
use crate::manifest::{Attachment, FORMAT, Manifest, is_safe_id};
use crate::repair::{plural, repair};
use crate::report::{Mode, Plan, Report};

/// The largest `manifest.json` read (1 MiB per 10,000 attachments is plenty).
pub(crate) const MANIFEST_LIMIT: u64 = 64 * 1024 * 1024;
/// Includes room for archive headers and encryption overhead.
pub const ARCHIVE_LIMIT: u64 = 1408 * 1024 * 1024;
pub const DATA_LIMIT: u64 = 64 * 1024 * 1024;
/// The 25 MiB attachment limit plus room for encryption.
const FILE_LIMIT: u64 = 26 * 1024 * 1024;
pub const TOTAL_LIMIT: u64 = 1280 * 1024 * 1024;
pub const COUNT_LIMIT: usize = 10_000;

pub(crate) fn check_sizes(manifest: &Manifest) -> Result<(), BackupError> {
    if manifest.data.size > DATA_LIMIT || manifest.attachments.len() > COUNT_LIMIT {
        return Err(BackupError::invalid(
            "Too many attachments or too much data.",
        ));
    }
    let mut total = manifest.data.size;
    for attachment in &manifest.attachments {
        let size = attachment.file.size;
        if size > FILE_LIMIT || size > TOTAL_LIMIT - total {
            return Err(BackupError::invalid(
                "Attachment data exceeds the backup size limit.",
            ));
        }
        total += size;
    }
    Ok(())
}

/// A backup that opened and passed every check.
#[derive(Clone, Debug, PartialEq)]
pub struct Backup {
    pub manifest: Manifest,
    pub data: Data,
    pub attachments: Vec<Attachment>,
}

/// How to import a backup.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ImportOptions {
    pub mode: Mode,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub now: Timestamp,
    /// The id for a new Inbox, when replacing with a backup that has none and no Inbox exists.
    pub inbox: String,
}

fn parse<T: serde::de::DeserializeOwned>(value: Value, what: &str) -> Result<T, BackupError> {
    serde_json::from_value(value).map_err(|error| BackupError::invalid(format!("{what}: {error}")))
}

fn read_json(bytes: &[u8], what: &str) -> Result<Value, BackupError> {
    serde_json::from_slice(bytes).map_err(|error| BackupError::invalid(format!("{what}: {error}")))
}

/// Opens a backup: decrypts it when needed, then checks the format version, the files, their
/// checksums and the JSON shape. Nothing is changed; the result goes to `plan`.
pub fn open(bytes: &[u8], password: Option<&str>) -> Result<Backup, BackupError> {
    read(bytes, password).map(|(backup, _)| backup)
}

/// Server restores need the original JSON as well as the checked domain data. Fields
/// written by other services, such as occurrence receipts, are part of the record.
pub fn open_snapshot(bytes: &[u8]) -> Result<(Backup, Value), BackupError> {
    read(bytes, None)
}

fn read(bytes: &[u8], password: Option<&str>) -> Result<(Backup, Value), BackupError> {
    if bytes.len() as u64 > ARCHIVE_LIMIT {
        return Err(BackupError::invalid(
            "The archive exceeds the backup size limit.",
        ));
    }
    let decrypted;
    let zip = if crypto::is_encrypted(bytes) {
        let password = password
            .filter(|password| !password.is_empty())
            .ok_or(BackupError::PasswordRequired)?;
        decrypted = crypto::decrypt(bytes, password)?;
        decrypted.as_slice()
    } else {
        bytes
    };
    let mut archive = Reader::open(zip)?;
    let manifest = read_json(&archive.read(MANIFEST_PATH, MANIFEST_LIMIT)?, MANIFEST_PATH)?;
    if manifest.get("format").and_then(Value::as_str) != Some(FORMAT) {
        return Err(BackupError::NotBackup);
    }
    let version = manifest
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| BackupError::invalid("manifest.json has no format version"))?;
    // Check the version before reading further: a newer format may lay files out differently.
    json::check(version)?;
    let manifest: Manifest = parse(manifest, MANIFEST_PATH)?;
    check_sizes(&manifest)?;
    let entry = &manifest.data;
    if entry.path != DATA_PATH {
        return Err(BackupError::invalid(
            "manifest.json lists an unexpected data file",
        ));
    }
    let data_bytes = archive.read(DATA_PATH, entry.size)?;
    if !entry.matches(&data_bytes) {
        return Err(BackupError::Checksum(DATA_PATH.to_owned()));
    }
    let mut raw = read_json(&data_bytes, DATA_PATH)?;
    drop(data_bytes);
    json::to_millis(&mut raw)?;
    crate::data::strip_device_fields(&mut raw);
    let data = Data::deserialize(&raw)
        .map_err(|error| BackupError::invalid(format!("{DATA_PATH}: {error}")))?;
    for (name, rows) in &data.other {
        if !rows
            .iter()
            .all(|row| !crate::data::Record::id(row).is_empty())
        {
            return Err(BackupError::invalid(format!(
                "{DATA_PATH}: every row of {name} needs an id"
            )));
        }
    }

    let mut attachments = Vec::with_capacity(manifest.attachments.len());
    for entry in &manifest.attachments {
        let expected = entry
            .file
            .path
            .strip_prefix("attachments/")
            .and_then(|name| {
                name.split_once('.')
                    .filter(|(id, _)| *id == entry.id && is_safe_id(id))
            });
        if expected.is_none() {
            return Err(BackupError::invalid(format!(
                "attachment {} has an unexpected path",
                entry.id
            )));
        }
        let bytes = archive.read(&entry.file.path, entry.file.size)?;
        if !entry.file.matches(&bytes) {
            return Err(BackupError::Checksum(entry.file.path.clone()));
        }
        attachments.push(Attachment {
            id: entry.id.clone(),
            name: entry.name.clone(),
            mime_type: entry.mime_type.clone(),
            bytes,
        });
    }
    Ok((
        Backup {
            manifest,
            data,
            attachments,
        },
        raw,
    ))
}

/// Points the backup's Inbox at the current one, so merging keeps a single Inbox.
fn adopt_inbox(backup: &mut Data, current: &Data) {
    let ours = current.projects.iter().find(|project| project.inbox);
    let theirs = backup.projects.iter().find(|project| project.inbox);
    let (Some(ours), Some(theirs)) = (ours, theirs) else {
        return;
    };
    if ours.id == theirs.id {
        return;
    }
    let (from, to) = (theirs.id.clone(), ours.id.clone());
    backup.projects.retain(|project| project.id != from);
    let renamed: HashMap<String, String> = [(format!("project:{from}"), format!("project:{to}"))]
        .into_iter()
        .collect();
    for project in &mut backup.projects {
        if project.parent_id.as_deref() == Some(from.as_str()) {
            project.parent_id = Some(to.clone());
        }
    }
    for section in &mut backup.sections {
        if section.project_id == from {
            section.project_id.clone_from(&to);
        }
    }
    for task in &mut backup.tasks {
        if task.project_id == from {
            task.project_id.clone_from(&to);
        }
    }
    for view in &mut backup.views {
        if let Some(id) = renamed.get(&view.id) {
            view.id.clone_from(id);
        }
    }
}

/// Plans an import of `backup` into `current` as one change. Nothing is applied: the caller
/// stores `change` in one transaction, so an import is all or nothing.
pub fn plan(backup: &Data, current: &Data, options: &ImportOptions) -> Plan {
    let mut backup = backup.portable();
    backup.keep_accounts(current);
    let mut warnings: Vec<String> = backup
        .dedupe()
        .into_iter()
        .map(|(name, count)| {
            format!(
                "{} of {name} repeated an id; the first of each was kept.",
                plural(count, "row", "rows")
            )
        })
        .collect();
    if options.mode == Mode::Merge {
        adopt_inbox(&mut backup, current);
    }
    let (mut next, mut tallies) = Data::combine(&backup, current, options.mode);
    if next.keep_device_settings(current)
        && let Some(tally) = tallies.get_mut("settings")
    {
        tally.removed = tally.removed.saturating_sub(1);
    }
    if !next.projects.iter().any(|project| project.inbox) {
        let inbox = current
            .projects
            .iter()
            .find(|project| project.inbox)
            .cloned()
            .unwrap_or_else(|| Project::inbox(options.inbox.clone(), options.now));
        if let Some(tally) = tallies.get_mut("projects") {
            if current
                .projects
                .iter()
                .any(|project| project.id == inbox.id)
            {
                tally.removed = tally.removed.saturating_sub(1);
            } else {
                tally.added += 1;
            }
        }
        next.projects.insert(0, inbox);
    }
    warnings.extend(repair(&mut next));
    Plan {
        change: Data::diff(current, &next),
        report: Report {
            mode: options.mode,
            collections: tallies,
            warnings,
        },
    }
}
