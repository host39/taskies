//! The keyring record: a statement that encryption with key `kid` was turned off, sealed with
//! that key. The account's keys live in its key vault (rsauth ADR-007); the vault cannot prove
//! to a device that it was removed by a holder of the key, so a device that removes it pushes
//! this record, and other devices that hold the key accept "no vault" only with it
//! (`docs/e2ee.md`, "Turning Off").

use serde::{Deserialize, Serialize};

use crate::aad::{KEYRING, frame};
use crate::encoding::{decode_exact, encode};
use crate::error::CryptoError;
use crate::key::{DataKey, KID_SIZE, NONCE_SIZE, TAG_SIZE};
use crate::{KEYRING_ID, Random};

/// The keyring format version.
pub const VERSION: u8 = 1;

/// A Poly1305 tag over the keyring, made with the data key.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(deny_unknown_fields)]
pub struct Seal {
    pub nonce: String,
    pub tag: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Keyring {
    pub id: String,
    pub v: u8,
    /// The key id that was turned off.
    pub kid: String,
    pub seal: Seal,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: i64,
}

impl Keyring {
    /// The keyring that says "off" for key `kid`, sealed with its data key.
    pub fn off(
        key: &DataKey,
        kid: &str,
        now: i64,
        source: &mut dyn Random,
    ) -> Result<Self, CryptoError> {
        decode_exact::<KID_SIZE>(kid, "kid")?;
        let mut keyring = Self {
            id: KEYRING_ID.to_owned(),
            v: VERSION,
            kid: kid.to_owned(),
            seal: Seal {
                nonce: String::new(),
                tag: String::new(),
            },
            updated_at: now,
        };
        let (nonce, tag) = key.seal(source, &[], &keyring.sealed_fields());
        keyring.seal = Seal {
            nonce: encode(&nonce),
            tag: encode(&tag),
        };
        Ok(keyring)
    }

    /// Checks the shape (what the server can check): id, version, key id and seal.
    pub fn check(&self) -> Result<(), CryptoError> {
        if self.id != KEYRING_ID {
            return Err(CryptoError::invalid(format!(
                "keyring: id must be {KEYRING_ID}"
            )));
        }
        if self.v != VERSION {
            return Err(CryptoError::invalid(format!(
                "keyring: v must be {VERSION}"
            )));
        }
        decode_exact::<KID_SIZE>(&self.kid, "keyring.kid")?;
        decode_exact::<NONCE_SIZE>(&self.seal.nonce, "keyring.seal.nonce")?;
        decode_exact::<TAG_SIZE>(&self.seal.tag, "keyring.seal.tag")?;
        Ok(())
    }

    /// What the seal covers, as associated data.
    fn sealed_fields(&self) -> Vec<u8> {
        let updated = self.updated_at.to_be_bytes();
        frame(KEYRING, &[&[self.v], self.kid.as_bytes(), &updated])
    }

    /// Checks the seal with `key`: a holder of the key turned encryption off.
    pub fn verify(&self, key: &DataKey) -> Result<(), CryptoError> {
        self.check().map_err(|_| CryptoError::Forged)?;
        let nonce = decode_exact::<NONCE_SIZE>(&self.seal.nonce, "keyring.seal.nonce")?;
        let tag = decode_exact::<TAG_SIZE>(&self.seal.tag, "keyring.seal.tag")?;
        key.open(&nonce, &tag, &self.sealed_fields())
            .map(|_| ())
            .map_err(|_| CryptoError::Forged)
    }
}
