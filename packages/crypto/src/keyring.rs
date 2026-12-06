//! The keyring record: whether E2EE is on, the key id, the data key wrapped under the passphrase
//! key and under the recovery key, and a seal made with the data key over everything else, so
//! only a holder of the key can change or turn off the keyring.

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::aad::{KEYRING, PASSPHRASE, RECOVERY, frame};
use crate::encoding::{decode_exact, encode};
use crate::error::CryptoError;
use crate::kdf::{KdfParams, check_passphrase};
use crate::key::{DataKey, KEY_SIZE, KID_SIZE, NONCE_SIZE, TAG_SIZE};
use crate::{KEYRING_ID, Random, random, recovery};

/// The keyring format version.
pub const VERSION: u8 = 1;

/// The data key wrapped under the passphrase key.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(deny_unknown_fields)]
pub struct PassphraseWrap {
    pub kdf: KdfParams,
    pub nonce: String,
    pub ct: String,
}

/// The data key wrapped under the recovery key.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(deny_unknown_fields)]
pub struct Wrap {
    pub nonce: String,
    pub ct: String,
}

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
    pub enabled: bool,
    pub kid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub passphrase: Option<PassphraseWrap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub recovery: Option<Wrap>,
    pub seal: Seal,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub updated_at: i64,
}

/// A new keyring with its data key and the recovery key to show the user once.
pub struct Created {
    pub keyring: Keyring,
    pub key: DataKey,
    /// Formatted for humans ([`recovery::format`]).
    pub recovery: Zeroizing<String>,
}

fn check_wrap(nonce: &str, ct: &str, field: &str) -> Result<(), CryptoError> {
    decode_exact::<NONCE_SIZE>(nonce, &format!("{field}.nonce"))?;
    decode_exact::<{ KEY_SIZE + TAG_SIZE }>(ct, &format!("{field}.ct"))?;
    Ok(())
}

fn passphrase_aad(kid: &str, kdf: &KdfParams) -> Vec<u8> {
    let [alg, m, t, p, salt] = kdf.fields();
    frame(PASSPHRASE, &[kid.as_bytes(), &alg, &m, &t, &p, &salt])
}

fn recovery_aad(kid: &str) -> Vec<u8> {
    frame(RECOVERY, &[kid.as_bytes()])
}

fn wrap_key(
    wrapping: &DataKey,
    key: &DataKey,
    aad: &[u8],
    source: &mut dyn Random,
) -> (String, String) {
    let (nonce, ct) = wrapping.seal(source, key.bytes(), aad);
    (encode(&nonce), encode(&ct))
}

fn unwrap_key(
    wrapping: &DataKey,
    nonce: &str,
    ct: &str,
    aad: &[u8],
) -> Result<DataKey, CryptoError> {
    let nonce = decode_exact::<NONCE_SIZE>(nonce, "wrap.nonce")?;
    let ct = decode_exact::<{ KEY_SIZE + TAG_SIZE }>(ct, "wrap.ct")?;
    let bytes = Zeroizing::new(wrapping.open(&nonce, &ct, aad)?);
    let mut key = [0u8; KEY_SIZE];
    key.copy_from_slice(&bytes);
    Ok(DataKey::new(key))
}

impl Keyring {
    /// Turns E2EE on: a new data key and key id, both wraps and the seal. Refuses short
    /// passphrases. The passphrase should be Unicode NFC.
    pub fn create(
        passphrase: &str,
        now: i64,
        source: &mut dyn Random,
    ) -> Result<Created, CryptoError> {
        check_passphrase(passphrase)?;
        let key = DataKey::generate(source);
        let kid = encode(&random::<KID_SIZE>(source));
        let recovery_key = recovery::generate(source);
        let (nonce, ct) = wrap_key(&recovery_key, &key, &recovery_aad(&kid), source);
        let mut keyring = Self {
            id: KEYRING_ID.to_owned(),
            v: VERSION,
            enabled: true,
            kid,
            passphrase: None,
            recovery: Some(Wrap { nonce, ct }),
            seal: Seal {
                nonce: String::new(),
                tag: String::new(),
            },
            updated_at: now,
        };
        keyring.wrap_passphrase(&key, passphrase, source)?;
        keyring.reseal(&key, source);
        Ok(Created {
            keyring,
            key,
            recovery: Zeroizing::new(recovery::format(&recovery_key)),
        })
    }

    /// Checks the shape (what the server can check): id, version, key id, seal, and both wraps
    /// with allowed KDF parameters when enabled, none when disabled.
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
        match (self.enabled, &self.passphrase, &self.recovery) {
            (true, Some(passphrase), Some(recovery)) => {
                passphrase.kdf.check()?;
                check_wrap(&passphrase.nonce, &passphrase.ct, "keyring.passphrase")?;
                check_wrap(&recovery.nonce, &recovery.ct, "keyring.recovery")
            }
            (true, _, _) => Err(CryptoError::invalid(
                "keyring: an enabled keyring needs both wraps",
            )),
            (false, None, None) => Ok(()),
            (false, _, _) => Err(CryptoError::invalid(
                "keyring: a disabled keyring has no wraps",
            )),
        }
    }

    /// What the seal covers, as associated data.
    fn sealed_fields(&self) -> Vec<u8> {
        let updated = self.updated_at.to_be_bytes();
        let version = [self.v];
        let mut fields: Vec<&[u8]> = vec![
            &version,
            if self.enabled { b"1" } else { b"0" },
            self.kid.as_bytes(),
            &updated,
        ];
        let kdf = self.passphrase.as_ref().map(|wrap| wrap.kdf.fields());
        match (&self.passphrase, &kdf) {
            (Some(wrap), Some([alg, m, t, p, salt])) => {
                fields.extend_from_slice(&[b"1", alg, m, t, p, salt]);
                fields.extend_from_slice(&[wrap.nonce.as_bytes(), wrap.ct.as_bytes()]);
            }
            _ => fields.push(b"0"),
        }
        match &self.recovery {
            Some(wrap) => {
                fields.extend_from_slice(&[b"1", wrap.nonce.as_bytes(), wrap.ct.as_bytes()]);
            }
            None => fields.push(b"0"),
        }
        frame(KEYRING, &fields)
    }

    fn reseal(&mut self, key: &DataKey, source: &mut dyn Random) {
        let (nonce, tag) = key.seal(source, &[], &self.sealed_fields());
        self.seal = Seal {
            nonce: encode(&nonce),
            tag: encode(&tag),
        };
    }

    fn wrap_passphrase(
        &mut self,
        key: &DataKey,
        passphrase: &str,
        source: &mut dyn Random,
    ) -> Result<(), CryptoError> {
        let kdf = KdfParams::generate(source);
        let derived = kdf.derive(passphrase)?;
        let (nonce, ct) = wrap_key(&derived, key, &passphrase_aad(&self.kid, &kdf), source);
        self.passphrase = Some(PassphraseWrap { kdf, nonce, ct });
        Ok(())
    }

    /// The `updatedAt` of a change made at `now`: always later than this keyring's, even when
    /// the device's clock is behind, so devices can refuse an older keyring as a rollback.
    fn after(&self, now: i64) -> i64 {
        now.max(self.updated_at.saturating_add(1))
    }

    /// Checks the seal with `key`: the keyring was made or last changed by a holder of the key.
    pub fn verify(&self, key: &DataKey) -> Result<(), CryptoError> {
        self.check().map_err(|_| CryptoError::Forged)?;
        let nonce = decode_exact::<NONCE_SIZE>(&self.seal.nonce, "keyring.seal.nonce")?;
        let tag = decode_exact::<TAG_SIZE>(&self.seal.tag, "keyring.seal.tag")?;
        key.open(&nonce, &tag, &self.sealed_fields())
            .map(|_| ())
            .map_err(|_| CryptoError::Forged)
    }

    /// The data key, unwrapped with the passphrase, after the seal verified.
    pub fn unlock(&self, passphrase: &str) -> Result<DataKey, CryptoError> {
        self.check()?;
        let Some(wrap) = self.passphrase.as_ref().filter(|_| self.enabled) else {
            return Err(CryptoError::invalid("End-to-end encryption is off."));
        };
        let derived = wrap.kdf.derive(passphrase)?;
        let key = unwrap_key(
            &derived,
            &wrap.nonce,
            &wrap.ct,
            &passphrase_aad(&self.kid, &wrap.kdf),
        )
        .map_err(|_| CryptoError::WrongPassphrase)?;
        self.verify(&key)?;
        Ok(key)
    }

    /// The data key, unwrapped with the typed recovery key, after the seal verified.
    pub fn recover(&self, text: &str) -> Result<DataKey, CryptoError> {
        self.check()?;
        let Some(wrap) = self.recovery.as_ref().filter(|_| self.enabled) else {
            return Err(CryptoError::invalid("End-to-end encryption is off."));
        };
        let recovery_key = recovery::parse(text)?;
        let key = unwrap_key(
            &recovery_key,
            &wrap.nonce,
            &wrap.ct,
            &recovery_aad(&self.kid),
        )
        .map_err(|_| CryptoError::WrongRecoveryKey)?;
        self.verify(&key)?;
        Ok(key)
    }

    /// The keyring with the data key wrapped under a new passphrase; the recovery wrap stays.
    pub fn rewrap(
        &self,
        key: &DataKey,
        passphrase: &str,
        now: i64,
        source: &mut dyn Random,
    ) -> Result<Self, CryptoError> {
        check_passphrase(passphrase)?;
        self.verify(key)?;
        if !self.enabled {
            return Err(CryptoError::invalid("End-to-end encryption is off."));
        }
        let mut next = self.clone();
        next.updated_at = self.after(now);
        next.wrap_passphrase(key, passphrase, source)?;
        next.reseal(key, source);
        Ok(next)
    }

    /// A keyring that only says "off" for key `kid`, sealed with its data key: what a device
    /// pushes after removing the account's key vault, so other devices that hold the key can
    /// tell a holder of the key turned encryption off (`docs/e2ee.md`).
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
            enabled: false,
            kid: kid.to_owned(),
            passphrase: None,
            recovery: None,
            seal: Seal {
                nonce: String::new(),
                tag: String::new(),
            },
            updated_at: now,
        };
        keyring.reseal(key, source);
        Ok(keyring)
    }

    /// The data key unwrapped from a passphrase wrap of key `kid` (a keyring wrap moved into
    /// the key vault); the caller checks the vault's seal with it.
    pub fn open_passphrase(
        kid: &str,
        wrap: &PassphraseWrap,
        passphrase: &str,
    ) -> Result<DataKey, CryptoError> {
        let derived = wrap.kdf.derive(passphrase)?;
        unwrap_key(
            &derived,
            &wrap.nonce,
            &wrap.ct,
            &passphrase_aad(kid, &wrap.kdf),
        )
        .map_err(|_| CryptoError::WrongPassphrase)
    }

    /// The data key unwrapped from a recovery wrap of key `kid` with the recovery key's bytes.
    pub fn open_recovery(
        kid: &str,
        wrap: &Wrap,
        recovery_key: &DataKey,
    ) -> Result<DataKey, CryptoError> {
        unwrap_key(recovery_key, &wrap.nonce, &wrap.ct, &recovery_aad(kid))
            .map_err(|_| CryptoError::WrongRecoveryKey)
    }

    /// The keyring turned off: no wraps, sealed with the data key so other devices can tell
    /// a holder of the key did it.
    pub fn disable(
        &self,
        key: &DataKey,
        now: i64,
        source: &mut dyn Random,
    ) -> Result<Self, CryptoError> {
        self.verify(key)?;
        let mut next = self.clone();
        next.enabled = false;
        next.passphrase = None;
        next.recovery = None;
        next.updated_at = self.after(now);
        next.reseal(key, source);
        Ok(next)
    }
}
