//! Associated data: a fixed label naming the purpose and version, then each field as a 4-byte
//! big-endian length and its bytes. Lengths make the encoding unambiguous, and the label keeps
//! a ciphertext made for one purpose from opening as another.

/// Record envelopes: `kid`, `kind`, `id`.
pub const RECORD: &str = "taskies/record/v1";
/// Attachment files: `kid`, attachment id.
pub const BLOB: &str = "taskies/blob/v1";
/// The DEK under the passphrase key: `kid`, `alg`, `m`, `t`, `p`, `salt`.
pub const PASSPHRASE: &str = "taskies/wrap/passphrase/v1";
/// The DEK under the recovery key: `kid`.
pub const RECOVERY: &str = "taskies/wrap/recovery/v1";
/// The keyring seal: every keyring field but the seal.
pub const KEYRING: &str = "taskies/keyring/v1";

/// Frames `label` and `fields` as associated data.
pub fn frame(label: &str, fields: &[&[u8]]) -> Vec<u8> {
    let size = 4 + label.len() + fields.iter().map(|field| 4 + field.len()).sum::<usize>();
    let mut out = Vec::with_capacity(size);
    for part in std::iter::once(label.as_bytes()).chain(fields.iter().copied()) {
        let length = u32::try_from(part.len()).unwrap_or(u32::MAX);
        out.extend_from_slice(&length.to_be_bytes());
        out.extend_from_slice(part);
    }
    out
}
