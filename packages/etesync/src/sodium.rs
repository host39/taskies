//! The libsodium primitives the Etebase protocol is built on, on RustCrypto: Argon2id key
//! derivation (`crypto_pwhash`), BLAKE2b hashes and subkeys (`crypto_generichash`,
//! `crypto_kdf`), XChaCha20-Poly1305 (`crypto_aead_xchacha20poly1305_ietf`), ISO/IEC 7816-4
//! padding (`sodium_pad`), and URL-safe Base64 without padding.

use std::fmt;

use argon2::{Algorithm, Argon2, Params, Version};
use blake2::digest::consts::U32;
use blake2::digest::{FixedOutput, Mac, Update};
use blake2::{Blake2b, Blake2bMac, Digest};
use chacha20poly1305::aead::{Aead, AeadInOut, KeyInit, Payload};
use chacha20poly1305::{Tag, XChaCha20Poly1305, XNonce};
use data_encoding::BASE64URL_NOPAD;

use crate::error::EtesyncError;

pub const KEY_SIZE: usize = 32;
pub const NONCE_SIZE: usize = 24;
pub const TAG_SIZE: usize = 16;
/// `crypto_pwhash_argon2id_SALTBYTES`: the first 16 bytes of an account's salt.
pub const SALT_SIZE: usize = 16;

/// `crypto_pwhash_argon2id` with `OPSLIMIT_SENSITIVE` (4 passes) and `MEMLIMIT_MODERATE`
/// (256 MiB), as every Etebase client derives an account's main key from its password.
pub fn derive_key(salt: &[u8], password: &str) -> Result<[u8; KEY_SIZE], EtesyncError> {
    let salt = salt
        .get(..SALT_SIZE)
        .ok_or_else(|| EtesyncError::crypto("the account's salt is too short"))?;
    let params = Params::new(256 * 1024, 4, 1, Some(KEY_SIZE))
        .map_err(|_| EtesyncError::crypto("bad Argon2 parameters"))?;
    let mut key = [0; KEY_SIZE];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|_| EtesyncError::crypto("the password could not be stretched"))?;
    Ok(key)
}

/// `crypto_kdf_derive_from_key`: subkey `id` of `key` in an 8-byte `context`.
pub fn kdf(key: &[u8; KEY_SIZE], id: u64, context: &[u8; 8]) -> [u8; KEY_SIZE] {
    let mut salt = [0; 16];
    salt[..8].copy_from_slice(&id.to_le_bytes());
    let mut persona = [0; 16];
    persona[..8].copy_from_slice(context);
    let mac = Blake2bMac::<U32>::new_with_salt_and_personal(Some(key), &salt, &persona)
        .expect("a 32-byte key, 16-byte salt and persona fit BLAKE2b");
    mac.finalize_fixed().into()
}

/// `crypto_generichash` with a 32-byte output, keyed when `key` is given.
pub fn hash(message: &[u8], key: Option<&[u8]>) -> Result<[u8; 32], EtesyncError> {
    match key {
        Some(key) => {
            let mut mac = <Blake2bMac<U32> as KeyInit>::new_from_slice(key)
                .map_err(|_| EtesyncError::crypto("a hash key must be 1 to 64 bytes"))?;
            Mac::update(&mut mac, message);
            Ok(mac.finalize().into_bytes().into())
        }
        None => Ok(Blake2b::<U32>::digest(message).into()),
    }
}

/// A running keyed or unkeyed BLAKE2b hash (`CryptoMac`).
pub enum Hasher {
    Keyed(Box<Blake2bMac<U32>>),
    Plain(Box<Blake2b<U32>>),
}

impl fmt::Debug for Hasher {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Hasher").finish_non_exhaustive()
    }
}

impl Hasher {
    pub fn new(key: Option<&[u8; KEY_SIZE]>) -> Self {
        match key {
            Some(key) => Self::Keyed(Box::new(
                <Blake2bMac<U32> as KeyInit>::new_from_slice(key)
                    .expect("a 32-byte key fits BLAKE2b"),
            )),
            None => Self::Plain(Box::new(Blake2b::<U32>::new())),
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        match self {
            Self::Keyed(mac) => Mac::update(mac.as_mut(), data),
            Self::Plain(hash) => Update::update(hash.as_mut(), data),
        }
    }

    /// The length as a little-endian `u32`, then the data.
    pub fn update_with_length(&mut self, data: &[u8]) {
        let length = u32::try_from(data.len()).unwrap_or(u32::MAX);
        self.update(&length.to_le_bytes());
        self.update(data);
    }

    pub fn finish(self) -> [u8; 32] {
        match self {
            Self::Keyed(mac) => mac.finalize().into_bytes().into(),
            Self::Plain(hash) => hash.finalize().into(),
        }
    }
}

fn cipher(key: &[u8; KEY_SIZE]) -> XChaCha20Poly1305 {
    XChaCha20Poly1305::new(key.into())
}

/// Seals `message`: the nonce, then the ciphertext with its tag.
pub fn seal(
    key: &[u8; KEY_SIZE],
    nonce: &[u8; NONCE_SIZE],
    message: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, EtesyncError> {
    let sealed = cipher(key)
        .encrypt(&XNonce::from(*nonce), Payload { msg: message, aad })
        .map_err(|_| EtesyncError::crypto("could not seal the encrypted value"))?;
    Ok([nonce.as_slice(), &sealed].concat())
}

/// Opens what [`seal`] made.
pub fn open(key: &[u8; KEY_SIZE], sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>, EtesyncError> {
    if sealed.len() < NONCE_SIZE + TAG_SIZE {
        return Err(EtesyncError::crypto("a sealed value is too short"));
    }
    let (nonce, rest) = sealed.split_at(NONCE_SIZE);
    let nonce = XNonce::try_from(nonce).map_err(|_| EtesyncError::crypto("a bad nonce"))?;
    cipher(key)
        .decrypt(&nonce, Payload { msg: rest, aad })
        .map_err(|_| EtesyncError::crypto("decryption failed: a wrong key or changed data"))
}

/// Seals `message` with the tag apart: returns the tag, and the nonce with the ciphertext.
pub fn seal_detached(
    key: &[u8; KEY_SIZE],
    nonce: &[u8; NONCE_SIZE],
    message: &[u8],
    aad: &[u8],
) -> Result<([u8; TAG_SIZE], Vec<u8>), EtesyncError> {
    let mut buffer = message.to_vec();
    let tag = cipher(key)
        .encrypt_inout_detached(&XNonce::from(*nonce), aad, buffer.as_mut_slice().into())
        .map_err(|_| EtesyncError::crypto("could not seal the encrypted value"))?;
    Ok((tag.into(), [nonce.as_slice(), &buffer].concat()))
}

/// Opens what [`seal_detached`] made.
pub fn open_detached(
    key: &[u8; KEY_SIZE],
    sealed: &[u8],
    tag: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, EtesyncError> {
    if sealed.len() < NONCE_SIZE {
        return Err(EtesyncError::crypto("a sealed value is too short"));
    }
    let tag = Tag::try_from(tag).map_err(|_| EtesyncError::crypto("a tag of the wrong size"))?;
    let (nonce, rest) = sealed.split_at(NONCE_SIZE);
    let nonce = XNonce::try_from(nonce).map_err(|_| EtesyncError::crypto("a bad nonce"))?;
    let mut buffer = rest.to_vec();
    cipher(key)
        .decrypt_inout_detached(&nonce, aad, buffer.as_mut_slice().into(), &tag)
        .map_err(|_| EtesyncError::crypto("decryption failed: a wrong key or changed data"))?;
    Ok(buffer)
}

/// `sodium_pad`: `0x80`, then zeros, up to the next multiple of `block` (a whole block when the
/// length already is one).
pub fn pad(data: &[u8], block: usize) -> Vec<u8> {
    let block = block.max(1);
    let length = data.len() + block - data.len() % block;
    let mut out = vec![0; length];
    out[..data.len()].copy_from_slice(data);
    out[data.len()] = 0x80;
    out
}

/// `sodium_unpad` with the buffer's own length as the block: drops the trailing zeros and the
/// `0x80` before them.
pub fn unpad(data: &[u8]) -> Result<Vec<u8>, EtesyncError> {
    if data.is_empty() {
        return Ok(Vec::new());
    }
    let end = data
        .iter()
        .rposition(|byte| *byte != 0)
        .filter(|&index| data[index] == 0x80)
        .ok_or_else(|| EtesyncError::crypto("bad padding"))?;
    Ok(data[..end].to_vec())
}

/// The padded size of `length` bytes of content (Padmé, at least 1 KiB blocks below 16 KiB).
pub fn padding(length: usize) -> usize {
    if length < (1 << 14) {
        return (length | ((1 << 10) - 1)) + 1;
    }
    let length = length as u64;
    let e = u64::from(length.ilog2());
    let s = u64::from(e.ilog2()) + 1;
    let mask = (1u64 << (e - s)) - 1;
    usize::try_from((length + mask) & !mask).unwrap_or(usize::MAX)
}

pub fn base64(bytes: &[u8]) -> String {
    BASE64URL_NOPAD.encode(bytes)
}

pub fn unbase64(text: &str) -> Result<Vec<u8>, EtesyncError> {
    BASE64URL_NOPAD
        .decode(text.as_bytes())
        .map_err(|_| EtesyncError::crypto("bad Base64"))
}

/// A 32-byte key from a slice.
pub fn key(bytes: &[u8]) -> Result<[u8; KEY_SIZE], EtesyncError> {
    bytes
        .try_into()
        .map_err(|_| EtesyncError::crypto("a key of the wrong size"))
}
