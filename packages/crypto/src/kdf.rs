//! The passphrase key: Argon2id (RFC 9106) of the passphrase with a random salt. The parameters
//! travel with the wrap, so they can grow later; a device refuses values outside a fixed range,
//! so a server cannot make it hang or run out of memory.

use argon2::{Algorithm, Argon2, Params, Version};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::encoding::{decode_exact, encode};
use crate::error::CryptoError;
use crate::key::{DataKey, KEY_SIZE};
use crate::{Random, random};

/// The only algorithm name.
pub const ALGORITHM: &str = "argon2id";
/// Default memory in KiB: 64 MiB.
pub const MEMORY: u32 = 64 * 1024;
/// Default passes.
pub const TIME: u32 = 10;
/// Default lanes: WebAssembly in the browser has one thread.
pub const LANES: u32 = 1;
/// Least memory a device accepts, in KiB: OWASP's 19 MiB minimum.
pub const MIN_MEMORY: u32 = 19 * 1024;
/// Most memory a device accepts, in KiB.
pub const MAX_MEMORY: u32 = 256 * 1024;
pub const MAX_TIME: u32 = 32;
pub const MAX_LANES: u32 = 4;
pub const SALT_SIZE: usize = 16;
/// Shortest passphrase, in characters.
pub const MIN_PASSPHRASE: usize = 12;

/// Argon2id parameters and salt, as stored in the keyring.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(deny_unknown_fields)]
pub struct KdfParams {
    pub alg: String,
    /// Memory in KiB.
    pub m: u32,
    /// Passes.
    pub t: u32,
    /// Lanes.
    pub p: u32,
    /// 16 bytes, base64url.
    pub salt: String,
}

impl KdfParams {
    /// The defaults with a fresh salt.
    pub fn generate(source: &mut dyn Random) -> Self {
        Self {
            alg: ALGORITHM.to_owned(),
            m: MEMORY,
            t: TIME,
            p: LANES,
            salt: encode(&random::<SALT_SIZE>(source)),
        }
    }

    /// Checks the algorithm, the ranges and the salt, without deriving anything.
    pub fn check(&self) -> Result<(), CryptoError> {
        if self.alg != ALGORITHM {
            return Err(CryptoError::invalid(format!("kdf.alg must be {ALGORITHM}")));
        }
        if !(MIN_MEMORY..=MAX_MEMORY).contains(&self.m) {
            return Err(CryptoError::invalid(format!(
                "kdf.m must be {MIN_MEMORY} to {MAX_MEMORY} KiB"
            )));
        }
        if !(1..=MAX_TIME).contains(&self.t) {
            return Err(CryptoError::invalid(format!(
                "kdf.t must be 1 to {MAX_TIME}"
            )));
        }
        if !(1..=MAX_LANES).contains(&self.p) {
            return Err(CryptoError::invalid(format!(
                "kdf.p must be 1 to {MAX_LANES}"
            )));
        }
        decode_exact::<SALT_SIZE>(&self.salt, "kdf.salt").map(|_| ())
    }

    /// The fields the passphrase wrap binds as associated data.
    pub(crate) fn fields(&self) -> [Vec<u8>; 5] {
        [
            self.alg.as_bytes().to_vec(),
            self.m.to_be_bytes().to_vec(),
            self.t.to_be_bytes().to_vec(),
            self.p.to_be_bytes().to_vec(),
            self.salt.as_bytes().to_vec(),
        ]
    }

    /// Derives the passphrase key. The passphrase should be Unicode NFC (the app normalizes it).
    pub fn derive(&self, passphrase: &str) -> Result<DataKey, CryptoError> {
        self.check()?;
        let salt = decode_exact::<SALT_SIZE>(&self.salt, "kdf.salt")?;
        let params = Params::new(self.m, self.t, self.p, Some(KEY_SIZE))
            .map_err(|error| CryptoError::invalid(format!("kdf: {error}")))?;
        let mut out = Zeroizing::new([0u8; KEY_SIZE]);
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into(passphrase.as_bytes(), &salt, out.as_mut())
            .map_err(|error| CryptoError::invalid(format!("kdf: {error}")))?;
        Ok(DataKey::new(*out))
    }
}

/// Refuses passphrases shorter than [`MIN_PASSPHRASE`] characters.
pub fn check_passphrase(passphrase: &str) -> Result<(), CryptoError> {
    if passphrase.chars().count() < MIN_PASSPHRASE {
        return Err(CryptoError::WeakPassphrase(MIN_PASSPHRASE));
    }
    Ok(())
}
