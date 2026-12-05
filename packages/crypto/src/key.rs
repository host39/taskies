//! The data key and the one AEAD every part of the format uses: XChaCha20-Poly1305 with a
//! random 24-byte nonce (safe to pick at random, unlike the 12-byte ChaCha20-Poly1305 nonce).

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::encoding::{decode_exact, encode};
use crate::error::CryptoError;
use crate::{Random, random};

pub const KEY_SIZE: usize = 32;
pub const NONCE_SIZE: usize = 24;
pub const TAG_SIZE: usize = 16;
/// Size of a key id.
pub const KID_SIZE: usize = 16;

/// A 256-bit key, wiped from memory when dropped.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct DataKey([u8; KEY_SIZE]);

impl DataKey {
    pub fn new(bytes: [u8; KEY_SIZE]) -> Self {
        Self(bytes)
    }

    pub fn generate(source: &mut dyn Random) -> Self {
        Self(random(source))
    }

    pub fn bytes(&self) -> &[u8; KEY_SIZE] {
        &self.0
    }

    /// The key as base64url, for the device's secret store.
    pub fn export(&self) -> String {
        encode(&self.0)
    }

    pub fn import(value: &str) -> Result<Self, CryptoError> {
        decode_exact::<KEY_SIZE>(value, "key").map(Self)
    }

    fn cipher(&self) -> XChaCha20Poly1305 {
        XChaCha20Poly1305::new(&self.0.into())
    }

    /// Encrypts `message` with a fresh random nonce. Returns the nonce and the ciphertext with
    /// its tag.
    pub fn seal(
        &self,
        source: &mut dyn Random,
        message: &[u8],
        aad: &[u8],
    ) -> ([u8; NONCE_SIZE], Vec<u8>) {
        let nonce: [u8; NONCE_SIZE] = random(source);
        let sealed = self
            .cipher()
            .encrypt(&XNonce::from(nonce), Payload { msg: message, aad })
            // Encryption only fails for messages beyond 256 GiB.
            .unwrap_or_default();
        (nonce, sealed)
    }

    /// Decrypts and authenticates; any change to the nonce, ciphertext or `aad` fails.
    pub fn open(
        &self,
        nonce: &[u8; NONCE_SIZE],
        sealed: &[u8],
        aad: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        self.cipher()
            .decrypt(&XNonce::from(*nonce), Payload { msg: sealed, aad })
            .map_err(|_| CryptoError::Damaged)
    }
}

impl std::fmt::Debug for DataKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("DataKey(..)")
    }
}
