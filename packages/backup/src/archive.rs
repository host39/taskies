//! The ZIP container: bytes in, bytes out.

use std::io::{Cursor, Read, Write};

use jiff::Timestamp;
use jiff::tz::Offset;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipArchive, ZipWriter};

use crate::error::BackupError;

/// A file to put in the archive. `compress` is off for data that is already compressed
/// (images).
pub(crate) struct Entry<'a> {
    pub path: String,
    pub bytes: &'a [u8],
    pub compress: bool,
}

fn modified(now: Timestamp) -> DateTime {
    let time = Offset::UTC.to_datetime(now);
    let parts = (
        u16::try_from(time.year()).ok(),
        u8::try_from(time.month()).ok(),
        u8::try_from(time.day()).ok(),
        u8::try_from(time.hour()).ok(),
        u8::try_from(time.minute()).ok(),
        u8::try_from(time.second()).ok(),
    );
    match parts {
        (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) => {
            DateTime::from_date_and_time(year, month, day, hour, minute, second).unwrap_or_default()
        }
        _ => DateTime::default(),
    }
}

/// Writes the entries, in order, into a ZIP archive.
pub(crate) fn write(entries: &[Entry<'_>], now: Timestamp) -> Result<Vec<u8>, BackupError> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let time = modified(now);
    for entry in entries {
        let method = if entry.compress {
            CompressionMethod::Deflated
        } else {
            CompressionMethod::Stored
        };
        let options = SimpleFileOptions::default()
            .compression_method(method)
            .last_modified_time(time)
            .large_file(entry.bytes.len() as u64 >= u64::from(u32::MAX));
        zip.start_file(entry.path.as_str(), options)
            .map_err(BackupError::write)?;
        zip.write_all(entry.bytes).map_err(BackupError::write)?;
    }
    Ok(zip.finish().map_err(BackupError::write)?.into_inner())
}

/// Reads files out of a ZIP archive.
pub(crate) struct Reader<'a> {
    archive: ZipArchive<Cursor<&'a [u8]>>,
}

impl<'a> Reader<'a> {
    pub(crate) fn open(bytes: &'a [u8]) -> Result<Self, BackupError> {
        let archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| BackupError::NotBackup)?;
        Ok(Self { archive })
    }

    /// Reads one file, at most `limit` bytes (a larger file is reported as damaged).
    pub(crate) fn read(&mut self, path: &str, limit: u64) -> Result<Vec<u8>, BackupError> {
        let file = self
            .archive
            .by_name(path)
            .map_err(|_| BackupError::Missing(path.to_owned()))?;
        let mut bytes = Vec::new();
        file.take(limit.saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|_| BackupError::Checksum(path.to_owned()))?;
        if bytes.len() as u64 > limit {
            return Err(BackupError::Checksum(path.to_owned()));
        }
        Ok(bytes)
    }
}
