//! End-to-end encryption for Taskies accounts (`docs/e2ee.md`).
//!
//! The data key (DEK) of an account encrypts its records ([`envelope`]) and attachment files
//! ([`blob`]); the [`keyring`] carries the DEK wrapped under a passphrase key ([`kdf`], Argon2id)
//! and under a [`recovery`] key. Every primitive comes from RustCrypto (`chacha20poly1305`,
//! `argon2`, `sha2`); this crate only fixes formats and associated data. It does no IO: the
//! caller passes randomness in ([`Random`]) and the clock as numbers.

pub mod aad;
pub mod blob;
pub mod encoding;
pub mod envelope;
pub mod error;
pub mod kdf;
pub mod key;
pub mod keyring;
pub mod legacy;
pub mod recovery;

#[cfg(test)]
mod tests;

pub use crate::envelope::Envelope;
pub use crate::error::CryptoError;
pub use crate::kdf::KdfParams;
pub use crate::key::DataKey;
pub use crate::keyring::{Created, Keyring, Seal, Wrap};

/// The id of the one keyring record (kind `keyring`).
pub const KEYRING_ID: &str = "keyring";

/// A source of cryptographically secure random bytes: `getrandom` in the apps, a fixed stream
/// in tests.
pub trait Random {
    fn fill(&mut self, bytes: &mut [u8]);
}

impl<F: FnMut(&mut [u8])> Random for F {
    fn fill(&mut self, bytes: &mut [u8]) {
        self(bytes);
    }
}

/// `N` random bytes.
pub(crate) fn random<const N: usize>(random: &mut dyn Random) -> [u8; N] {
    let mut bytes = [0u8; N];
    random.fill(&mut bytes);
    bytes
}
