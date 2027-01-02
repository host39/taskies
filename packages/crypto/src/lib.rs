//! End-to-end encryption for Taskies accounts (`docs/e2ee.md`), on rsauth's shared formats
//! (its ADR-023): record envelopes, chunked files, and the server's check of a record's key.
//!
//! This crate only names what belongs to Taskies, so every app and the server agree on it: the
//! labels that are authenticated with each record and file, and which JSON claims to be an
//! envelope. It does no IO: the caller passes randomness in.

use rsauth::vault::encoding::decode;
use rsauth::vault::{Envelope, FileOpener, FileSealer, Kid, RECORD_PADDING, Random, VaultError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Builder;

#[cfg(feature = "testing")]
pub mod testing;
#[cfg(test)]
mod tests;

pub use rsauth::MAX_MEMBERS as MAX_GROUP_MEMBERS;
#[cfg(feature = "server")]
pub use rsauth::vault::OsRandom;
pub use rsauth::vault::{HeldGroup, KeyRing, Keys, RetiredKey, Trust, sealed_size};
pub use rsauth::{JobVault, Refusal, VaultStatus, admit};

/// The label of every encrypted record.
const RECORD: &str = "taskies/record/v1";
/// The label of what the members of a shared list see of a record.
const SHARED: &str = "taskies/shared/v1";
/// The label of what only the owner of a shared list sees of a record.
const OWN: &str = "taskies/own/v1";
/// The label of every encrypted attachment file.
const FILE: &str = "taskies/file/v1";
/// How every encrypted file starts.
const FILE_MAGIC: &[u8] = b"RSF1";

/// A stable RSAuth group ID for a list in the owner's account.
pub fn list_group(owner: &str, list: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"taskies/list-group/v1\0");
    for field in [owner, list] {
        digest.update((field.len() as u64).to_be_bytes());
        digest.update(field.as_bytes());
    }
    let digest = digest.finalize();
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    Builder::from_custom_bytes(bytes).into_uuid().to_string()
}

/// A record of a shared list, encrypted for its members. The server reads the list, to know who
/// gets the record, and the group, to check the key.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Shared {
    /// The project id of the list.
    pub list: String,
    /// The rsauth group (its ADR-024) whose key sealed `shared`.
    pub group: String,
    /// What the members see.
    pub shared: Envelope,
    /// What stays with the owner, under the owner's account key. Members never get it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own: Option<Envelope>,
}

/// True when a record's data claims to be encrypted, well-formed or not.
pub fn claims(data: &Value) -> bool {
    data.get("sealed").is_some() || claims_shared(data)
}

/// True when a record's data claims to be encrypted for the members of a shared list.
pub fn claims_shared(data: &Value) -> bool {
    data.get("shared").is_some()
}

/// The envelope in a record's data, checked as far as is possible without the key.
pub fn parse(data: &Value) -> Result<Envelope, VaultError> {
    let envelope =
        Envelope::deserialize(data).map_err(|error| VaultError::Invalid(error.to_string()))?;
    check(&envelope)?;
    Ok(envelope)
}

/// The record of a shared list in a record's data, checked as far as is possible without a key.
pub fn parse_shared(data: &Value) -> Result<Shared, VaultError> {
    let shared =
        Shared::deserialize(data).map_err(|error| VaultError::Invalid(error.to_string()))?;
    check(&shared.shared)?;
    shared.own.as_ref().map_or(Ok(()), check)?;
    Ok(shared)
}

fn check(envelope: &Envelope) -> Result<(), VaultError> {
    Kid::parse(&envelope.kid)?;
    // The JSON is padded to whole blocks, with an algorithm id, a nonce, and a tag around it.
    if decode(&envelope.sealed, "sealed")?.len() <= RECORD_PADDING {
        return Err(VaultError::Invalid("sealed is too short".to_owned()));
    }
    Ok(())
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

/// Which part of a shared list's record an envelope holds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Part {
    /// What the members see, under the group's key.
    Shared,
    /// What stays with the owner, under the owner's account key.
    Own,
}

impl Part {
    fn label(self) -> &'static str {
        match self {
            Self::Shared => SHARED,
            Self::Own => OWN,
        }
    }
}

/// Encrypts one part of record `kind` / `id` of a shared list.
pub fn seal_part(
    keys: &Keys,
    source: &mut dyn Random,
    part: Part,
    kind: &str,
    id: &str,
    data: &Value,
) -> Result<Envelope, VaultError> {
    keys.seal_value(source, part.label(), kind, id, data)
}

/// Decrypts one part of record `kind` / `id` of a shared list.
pub fn open_part(
    keys: &Keys,
    part: Part,
    kind: &str,
    id: &str,
    envelope: &Envelope,
) -> Result<Value, VaultError> {
    keys.open_value(part.label(), kind, id, envelope)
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
