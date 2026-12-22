//! End-to-end encryption for Taskies accounts (`docs/e2ee.md`), on rsauth's shared formats
//! (its ADR-023): record envelopes, chunked files, and the server's check of a record's key.
//!
//! This crate only names what belongs to Taskies, so every app and the server agree on it: the
//! labels that are authenticated with each record and file, and which JSON claims to be an
//! envelope. It does no IO: the caller passes randomness in.

use rsauth::vault::encoding::decode;
use rsauth::vault::{
    Envelope, FileOpener, FileSealer, Keys, Kid, RECORD_PADDING, Random, RetiredKey, VaultError,
};
use serde::Deserialize;
use serde_json::Value;

#[cfg(test)]
mod tests;

pub use rsauth::vault::sealed_size;
pub use rsauth::{Refusal, VaultStatus, admit};

/// The label of every encrypted record.
const RECORD: &str = "taskies/record/v1";
/// The label of every encrypted attachment file.
const FILE: &str = "taskies/file/v1";
/// How every encrypted file starts.
const FILE_MAGIC: &[u8] = b"RSF1";

/// True when a record's data claims to be encrypted (has a `sealed` field), well-formed or not.
pub fn claims(data: &Value) -> bool {
    data.get("sealed").is_some()
}

/// The envelope in a record's data, checked as far as is possible without the key.
pub fn parse(data: &Value) -> Result<Envelope, VaultError> {
    let envelope =
        Envelope::deserialize(data).map_err(|error| VaultError::Invalid(error.to_string()))?;
    Kid::parse(&envelope.kid)?;
    // The JSON is padded to whole blocks, with an algorithm id, a nonce, and a tag around it.
    if decode(&envelope.sealed, "sealed")?.len() <= RECORD_PADDING {
        return Err(VaultError::Invalid("sealed is too short".to_owned()));
    }
    Ok(envelope)
}

/// Encrypts the data of record `kind` / `id`.
pub fn seal(
    keys: &Keys,
    source: &mut dyn Random,
    kind: &str,
    id: &str,
    data: &Value,
) -> Result<Envelope, VaultError> {
    keys.seal_value(source, RECORD, kind, id, data)
}

/// Decrypts the data of record `kind` / `id`; [`VaultError::OtherKey`] when `keys` did not seal it.
pub fn open(keys: &Keys, kind: &str, id: &str, envelope: &Envelope) -> Result<Value, VaultError> {
    keys.open_value(RECORD, kind, id, envelope)
}

/// The keys that `keys` replaced, newest first, as far as `retired` leads: records and files that
/// were not encrypted again yet still open with them. Entries that do not verify are left out.
pub fn older(keys: &Keys, retired: &[RetiredKey]) -> Vec<Keys> {
    let mut found: Vec<Keys> = Vec::new();
    // Each key replaces at most one other, so the chain has no more links than `retired`.
    while found.len() < retired.len() {
        let newest = found.last().unwrap_or(keys);
        let Some(next) = retired
            .iter()
            .find_map(|retired| newest.open_retired(retired).ok())
        else {
            break;
        };
        found.push(next);
    }
    found
}

/// Starts encrypting the file of attachment `id`.
pub fn seal_file(keys: &Keys, source: &mut dyn Random, id: &str) -> FileSealer {
    keys.file_sealer(source, FILE, id)
}

/// Starts decrypting the file of attachment `id` from its header and its encrypted size.
pub fn open_file(
    keys: &Keys,
    id: &str,
    header: &[u8],
    size: u64,
) -> Result<FileOpener, VaultError> {
    keys.file_opener(FILE, id, header, size)
}

/// True when a file of `size` bytes that starts with `header` looks encrypted.
pub fn is_sealed_file(header: &[u8], size: u64) -> bool {
    header.starts_with(FILE_MAGIC) && size >= sealed_size(0)
}
