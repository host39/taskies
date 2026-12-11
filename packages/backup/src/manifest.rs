use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::data::Counts;

/// The `format` value every manifest carries.
pub const FORMAT: &str = "taskies-backup";

/// `manifest.json`: what the archive holds and how to check it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    /// Always `taskies-backup`.
    pub format: String,
    /// The backup format version (`FORMAT_VERSION` when written by this code).
    pub version: u32,
    /// The version of the app that wrote the backup.
    pub app: String,
    /// When the backup was written, ISO 8601 in UTC.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub created_at: jiff::Timestamp,
    /// The projects the backup was limited to, or `null` for everything.
    #[serde(default)]
    pub projects: Option<Vec<String>>,
    /// Rows in each collection of `data.json`.
    pub counts: Counts,
    /// `data.json`.
    pub data: FileEntry,
    #[serde(default)]
    pub attachments: Vec<AttachmentEntry>,
}

/// A file in the archive with its size and SHA-256 checksum.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub size: u64,
    /// Lowercase hexadecimal.
    pub sha256: String,
}

/// An attachment: stored as `attachments/<id>.<ext>` and referenced from `data.json` by id.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AttachmentEntry {
    pub id: String,
    /// The original file name.
    pub name: String,
    pub mime_type: String,
    #[serde(flatten)]
    pub file: FileEntry,
}

/// An attachment's metadata and bytes.
#[derive(Clone, Debug, PartialEq)]
pub struct Attachment {
    pub id: String,
    /// The original file name.
    pub name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

pub(crate) fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

impl FileEntry {
    pub(crate) fn new(path: String, bytes: &[u8]) -> Self {
        Self {
            path,
            size: bytes.len() as u64,
            sha256: sha256(bytes),
        }
    }

    /// True when `bytes` have this entry's size and checksum.
    pub(crate) fn matches(&self, bytes: &[u8]) -> bool {
        bytes.len() as u64 == self.size && sha256(bytes) == self.sha256
    }
}

/// True for ids that can name a file in the archive: 1 to 128 ASCII letters, digits, `-`, `_`.
pub fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// The file extension for an attachment: from its name, else from its MIME type, else `bin`.
pub(crate) fn extension(name: &str, mime_type: &str) -> String {
    let named = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .filter(|ext| {
            !ext.is_empty() && ext.len() <= 10 && ext.bytes().all(|b| b.is_ascii_alphanumeric())
        });
    named.unwrap_or_else(|| {
        match mime_type {
            "image/jpeg" => "jpg",
            "image/png" => "png",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "image/svg+xml" => "svg",
            "application/pdf" => "pdf",
            "text/plain" => "txt",
            _ => "bin",
        }
        .to_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksum_is_lowercase_hex() {
        assert_eq!(
            sha256(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn extension_prefers_the_name() {
        assert_eq!(extension("Photo.JPEG", "image/png"), "jpeg");
        assert_eq!(extension("scan", "image/png"), "png");
        assert_eq!(extension("notes.", "application/x-unknown"), "bin");
        assert_eq!(extension("../../evil/..", "text/plain"), "txt");
    }

    #[test]
    fn only_plain_ids_are_safe() {
        assert!(is_safe_id("a1-b_2"));
        assert!(!is_safe_id("../x"));
        assert!(!is_safe_id(""));
    }
}
