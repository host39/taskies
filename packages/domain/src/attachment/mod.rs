//! Attachment rules (issue #5): limits, clean names and MIME types, and the check every stored
//! record passes, on the device and on the server.
//!
//! The bytes never pass through the domain. Callers hash them (SHA-256) and pass the size and
//! checksum in, so the same rules run in WebAssembly and on the server without IO.

use serde::{Deserialize, Serialize};

use crate::error::DomainError;
use crate::model::{Attachment, Timestamp};

/// Largest file one attachment may hold: 25 MiB.
pub const MAX_SIZE: u64 = 25 * 1024 * 1024;
/// Longest file name, in characters. Longer names are shortened, keeping the extension.
pub const MAX_NAME: usize = 255;
/// Longest MIME type, in bytes (RFC 6838 allows 127 per part; one is plenty).
pub const MAX_MIME: usize = 127;
/// The MIME type of files whose type is unknown or malformed.
pub const UNKNOWN_MIME: &str = "application/octet-stream";

/// Image types the apps show as thumbnails. SVG is left out on purpose: it can carry scripts,
/// so it is only ever downloaded, like any other file.
const PREVIEWABLE: [&str; 6] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/bmp",
];

/// What the device knows about a picked file before it is stored.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewAttachment {
    pub task_id: String,
    pub name: String,
    /// As the browser or OS reports it; empty when unknown.
    #[serde(default)]
    pub mime_type: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub size: u64,
    pub sha256: String,
}

impl NewAttachment {
    /// Checks the size and checksum, cleans the name and MIME type, and makes the record.
    pub fn create(self, id: String, now: Timestamp) -> Result<Attachment, DomainError> {
        if self.task_id.trim().is_empty() {
            return Err(DomainError::invalid("taskId", "must not be empty"));
        }
        check_size(self.size)?;
        let attachment = Attachment {
            id,
            task_id: self.task_id,
            name: clean_name(&self.name)?,
            mime_type: clean_mime(&self.mime_type),
            size: self.size,
            sha256: self.sha256.trim().to_ascii_lowercase(),
            created_at: now,
            updated_at: now,
        };
        check(&attachment)?;
        Ok(attachment)
    }
}

/// Checks a stored or synced record: ids present, a clean name and MIME type, a size within
/// [`MAX_SIZE`], and a SHA-256 in lowercase hexadecimal. The server runs it on every pushed
/// attachment, so a device cannot store a record the apps would refuse to make.
pub fn check(attachment: &Attachment) -> Result<(), DomainError> {
    if attachment.id.trim().is_empty() {
        return Err(DomainError::invalid("id", "must not be empty"));
    }
    if attachment.task_id.trim().is_empty() {
        return Err(DomainError::invalid("taskId", "must not be empty"));
    }
    check_size(attachment.size)?;
    if clean_name(&attachment.name).as_deref() != Ok(attachment.name.as_str()) {
        return Err(DomainError::invalid(
            "name",
            "must be a plain file name of at most 255 characters",
        ));
    }
    if !is_mime(&attachment.mime_type) {
        return Err(DomainError::invalid(
            "mimeType",
            "must be a lowercase type/subtype",
        ));
    }
    if !is_sha256(&attachment.sha256) {
        return Err(DomainError::invalid(
            "sha256",
            "must be 64 lowercase hexadecimal digits",
        ));
    }
    Ok(())
}

/// Refuses empty files and files over [`MAX_SIZE`].
pub fn check_size(size: u64) -> Result<(), DomainError> {
    if size == 0 {
        return Err(DomainError::invalid("size", "the file is empty"));
    }
    if size > MAX_SIZE {
        return Err(DomainError::invalid(
            "size",
            format!("the file is larger than {} MiB", MAX_SIZE / (1024 * 1024)),
        ));
    }
    Ok(())
}

/// The file name without folders (`/` or `\`) or control characters, trimmed, and shortened to
/// [`MAX_NAME`] characters with its extension kept.
pub fn clean_name(name: &str) -> Result<String, DomainError> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base.chars().filter(|c| !c.is_control()).collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return Err(DomainError::invalid("name", "must not be empty"));
    }
    if cleaned.chars().count() <= MAX_NAME {
        return Ok(cleaned.to_owned());
    }
    let extension = cleaned
        .rsplit_once('.')
        .map(|(_, extension)| extension)
        .filter(|extension| (1..=10).contains(&extension.chars().count()));
    Ok(match extension {
        Some(extension) => {
            let keep = MAX_NAME - extension.chars().count() - 1;
            let stem: String = cleaned.chars().take(keep).collect();
            format!("{}.{extension}", stem.trim_end())
        }
        None => cleaned
            .chars()
            .take(MAX_NAME)
            .collect::<String>()
            .trim_end()
            .to_owned(),
    })
}

/// A MIME type as stored: lowercase `type/subtype` without parameters; [`UNKNOWN_MIME`] when
/// the input is empty or malformed.
pub fn clean_mime(value: &str) -> String {
    let essence = value
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if is_mime(&essence) {
        essence
    } else {
        UNKNOWN_MIME.to_owned()
    }
}

fn is_token(part: &str) -> bool {
    !part.is_empty()
        && part.bytes().all(|byte| {
            byte.is_ascii_lowercase()
                || byte.is_ascii_digit()
                || matches!(
                    byte,
                    b'!' | b'#' | b'$' | b'&' | b'-' | b'^' | b'_' | b'.' | b'+'
                )
        })
}

fn is_mime(value: &str) -> bool {
    value.len() <= MAX_MIME
        && value
            .split_once('/')
            .is_some_and(|(kind, subtype)| is_token(kind) && is_token(subtype))
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// True for image types the apps may show as a thumbnail (never SVG).
pub fn is_previewable(mime_type: &str) -> bool {
    PREVIEWABLE.contains(&mime_type)
}

/// The ids of the attachments of these tasks, deleted with them.
pub fn owned<'a>(attachments: &'a [Attachment], tasks: &[String]) -> Vec<&'a str> {
    attachments
        .iter()
        .filter(|attachment| tasks.contains(&attachment.task_id))
        .map(|attachment| attachment.id.as_str())
        .collect()
}

#[cfg(test)]
mod tests;
