use std::collections::HashSet;

use jiff::civil::Date;
use serde::{Deserialize, Serialize};
use taskies_domain::Timestamp;

use crate::archive::{self, Entry};
use crate::crypto::{self, WORK_FACTOR};
use crate::data::Data;
use crate::error::BackupError;
use crate::import::{MANIFEST_LIMIT, check_sizes};
use crate::json::{self, FORMAT_VERSION};
use crate::manifest::{
    Attachment, AttachmentEntry, FORMAT, FileEntry, Manifest, extension, is_safe_id,
};

/// The data file inside the archive.
pub const DATA_PATH: &str = "data.json";
/// The manifest inside the archive.
pub const MANIFEST_PATH: &str = "manifest.json";

fn yes() -> bool {
    true
}

fn work_factor() -> u8 {
    WORK_FACTOR
}

/// How to write a backup.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    /// The app version, recorded in the manifest.
    pub app: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub now: Timestamp,
    /// Only these projects (with their sub-projects, sections, tasks, and the labels those
    /// tasks use); absent or `null` for everything.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    #[serde(default)]
    pub projects: Option<Vec<String>>,
    /// Include attachment files (on by default).
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    #[serde(default = "yes")]
    pub attachments: bool,
    /// Encrypt the whole archive with this password (age, scrypt).
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    #[serde(default)]
    pub password: Option<String>,
    /// The scrypt work factor; leave it out outside tests.
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<u8>"))]
    #[serde(default = "work_factor")]
    pub work_factor: u8,
}

impl ExportOptions {
    pub fn new(app: impl Into<String>, now: Timestamp) -> Self {
        Self {
            app: app.into(),
            now,
            projects: None,
            attachments: true,
            password: None,
            work_factor: WORK_FACTOR,
        }
    }
}

/// `taskies-backup-YYYY-MM-DD.zip`, or `.zip.age` when encrypted.
pub fn file_name(date: Date, encrypted: bool) -> String {
    let suffix = if encrypted { ".zip.age" } else { ".zip" };
    format!("taskies-backup-{date}{suffix}")
}

/// The part of `data` that belongs to `projects`: those projects and their sub-projects, their
/// sections and tasks, the time entries and attachments of those tasks, the labels those tasks use, and the
/// view options of all of them. Saved filters and collections this version does not know are
/// left out.
pub fn select(data: &Data, projects: &[String]) -> Data {
    let mut chosen: HashSet<&str> = projects.iter().map(String::as_str).collect();
    loop {
        let before = chosen.len();
        for project in &data.projects {
            if project
                .parent_id
                .as_deref()
                .is_some_and(|parent| chosen.contains(parent))
            {
                chosen.insert(project.id.as_str());
            }
        }
        if chosen.len() == before {
            break;
        }
    }
    let tasks: Vec<_> = data
        .tasks
        .iter()
        .filter(|task| chosen.contains(task.project_id.as_str()))
        .cloned()
        .collect();
    let picked: HashSet<&str> = tasks.iter().map(|task| task.id.as_str()).collect();
    let time_entries: Vec<_> = data
        .time_entries
        .iter()
        .filter(|entry| picked.contains(entry.task_id.as_str()))
        .cloned()
        .collect();
    let attachments: Vec<_> = data
        .attachments
        .iter()
        .filter(|attachment| picked.contains(attachment.task_id.as_str()))
        .cloned()
        .collect();
    let used: HashSet<&str> = tasks
        .iter()
        .flat_map(|task| task.labels.iter().map(String::as_str))
        .collect();
    let labels: Vec<_> = data
        .labels
        .iter()
        .filter(|label| used.contains(label.id.as_str()))
        .cloned()
        .collect();
    let views: HashSet<String> = chosen
        .iter()
        .map(|id| format!("project:{id}"))
        .chain(labels.iter().map(|label| format!("label:{}", label.id)))
        .collect();
    Data {
        projects: data
            .projects
            .iter()
            .filter(|project| chosen.contains(project.id.as_str()))
            .cloned()
            .collect(),
        sections: data
            .sections
            .iter()
            .filter(|section| chosen.contains(section.project_id.as_str()))
            .cloned()
            .collect(),
        views: data
            .views
            .iter()
            .filter(|view| views.contains(&view.id))
            .cloned()
            .collect(),
        labels,
        tasks,
        time_entries,
        attachments,
        ..Data::default()
    }
}

/// `data.json`: pretty printed, camelCase fields, ISO 8601 timestamps.
pub(crate) fn data_json(data: &Data) -> Result<Vec<u8>, BackupError> {
    encode(serde_json::to_value(data).map_err(BackupError::write)?)
}

fn encode(mut value: serde_json::Value) -> Result<Vec<u8>, BackupError> {
    json::to_iso(&mut value);
    let mut bytes = serde_json::to_vec_pretty(&value).map_err(BackupError::write)?;
    bytes.push(b'\n');
    Ok(bytes)
}

/// Writes a backup archive of `data` (and `attachments`), encrypted when a password is given.
pub fn export(
    data: &Data,
    attachments: &[Attachment],
    options: &ExportOptions,
) -> Result<Vec<u8>, BackupError> {
    let data = match &options.projects {
        Some(projects) => select(&data.portable(), projects),
        None => data.portable(),
    };
    write(&data, data_json(&data)?, attachments, options)
}

/// Preserve the complete sync records while validating the same format as an app backup.
pub fn export_snapshot(
    mut records: serde_json::Value,
    attachments: &[Attachment],
    app: &str,
    now: Timestamp,
) -> Result<Vec<u8>, BackupError> {
    crate::data::strip_device_fields(&mut records);
    let data = Data::deserialize(&records).map_err(BackupError::write)?;
    write(
        &data,
        encode(records)?,
        attachments,
        &ExportOptions::new(app, now),
    )
}

fn write(
    data: &Data,
    data_bytes: Vec<u8>,
    attachments: &[Attachment],
    options: &ExportOptions,
) -> Result<Vec<u8>, BackupError> {
    let created_at = jiff::Timestamp::from_millisecond(options.now).map_err(BackupError::write)?;
    // A partial backup carries the files of its attachment records only.
    let chosen: HashSet<&str> = data.attachments.iter().map(|row| row.id.as_str()).collect();
    let attachments: Vec<&Attachment> = attachments
        .iter()
        .filter(|_| options.attachments)
        .filter(|file| options.projects.is_none() || chosen.contains(file.id.as_str()))
        .collect();
    let mut entries = Vec::with_capacity(attachments.len());
    for attachment in &attachments {
        if !is_safe_id(&attachment.id) {
            return Err(BackupError::Write(format!(
                "attachment id {} is not a plain id",
                attachment.id
            )));
        }
        let path = format!(
            "attachments/{}.{}",
            attachment.id,
            extension(&attachment.name, &attachment.mime_type)
        );
        entries.push(AttachmentEntry {
            id: attachment.id.clone(),
            name: attachment.name.clone(),
            mime_type: attachment.mime_type.clone(),
            file: FileEntry::new(path, &attachment.bytes),
        });
    }
    let manifest = Manifest {
        format: FORMAT.to_owned(),
        version: FORMAT_VERSION,
        app: options.app.clone(),
        created_at,
        projects: options.projects.clone(),
        counts: data.counts(),
        data: FileEntry::new(DATA_PATH.to_owned(), &data_bytes),
        attachments: entries,
    };
    check_sizes(&manifest).map_err(BackupError::write)?;
    let mut manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(BackupError::write)?;
    manifest_bytes.push(b'\n');

    if manifest_bytes.len() as u64 > MANIFEST_LIMIT {
        return Err(BackupError::Write(
            "The manifest exceeds the backup size limit.".to_owned(),
        ));
    }
    let mut files = vec![
        Entry {
            path: MANIFEST_PATH.to_owned(),
            bytes: &manifest_bytes,
            compress: true,
        },
        Entry {
            path: DATA_PATH.to_owned(),
            bytes: &data_bytes,
            compress: true,
        },
    ];
    for (entry, attachment) in manifest.attachments.iter().zip(&attachments) {
        files.push(Entry {
            path: entry.file.path.clone(),
            bytes: &attachment.bytes,
            compress: !attachment.mime_type.starts_with("image/"),
        });
    }
    let zip = archive::write(&files, created_at)?;
    match options.password.as_deref() {
        Some(password) => crypto::encrypt(&zip, password, options.work_factor),
        None => Ok(zip),
    }
}
