//! Encrypted attachment files: `TKE1`, a 24-byte nonce, then the ciphertext and its tag.

use crate::Random;
use crate::aad::{BLOB, frame};
use crate::error::CryptoError;
use crate::key::{DataKey, NONCE_SIZE, TAG_SIZE};

pub const MAGIC: &[u8; 4] = b"TKE1";
/// Bytes an encrypted file has more than the file.
pub const OVERHEAD: u64 = (MAGIC.len() + NONCE_SIZE + TAG_SIZE) as u64;

/// The size of a file of `size` bytes once encrypted.
pub fn sealed_size(size: u64) -> u64 {
    size + OVERHEAD
}

/// Encrypts the bytes of attachment `id`.
pub fn seal(key: &DataKey, kid: &str, id: &str, bytes: &[u8], source: &mut dyn Random) -> Vec<u8> {
    let aad = frame(BLOB, &[kid.as_bytes(), id.as_bytes()]);
    let (nonce, ct) = key.seal(source, bytes, &aad);
    let mut out = Vec::with_capacity(MAGIC.len() + NONCE_SIZE + ct.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    out
}

/// True when `bytes` start like an encrypted file.
pub fn is_sealed(bytes: &[u8]) -> bool {
    bytes.len() as u64 >= OVERHEAD && bytes.starts_with(MAGIC)
}

/// Decrypts the bytes of attachment `id`.
pub fn open(key: &DataKey, kid: &str, id: &str, bytes: &[u8]) -> Result<Vec<u8>, CryptoError> {
    if !is_sealed(bytes) {
        return Err(CryptoError::Damaged);
    }
    let (nonce, ct) = bytes[MAGIC.len()..].split_at(NONCE_SIZE);
    let nonce: [u8; NONCE_SIZE] = nonce.try_into().map_err(|_| CryptoError::Damaged)?;
    let aad = frame(BLOB, &[kid.as_bytes(), id.as_bytes()]);
    key.open(&nonce, ct, &aad)
}
