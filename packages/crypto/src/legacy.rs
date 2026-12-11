//! Keyring wraps inside the account's key vault (rsauth ADR-007, `docs/e2ee.md`).
//!
//! Moving to the vault keeps the data key and its key id. A device that holds the key moves the
//! keyring's two wraps into vault slots of scheme [`SCHEME`] unchanged, so the old passphrase and
//! recovery key keep working before any device has typed them again; [`KeyringScheme`] opens
//! those slots for the vault's client library, which then checks the vault's seal with the key.
//! A device replaces a legacy slot with an `rsauth/v1` one as soon as it has the secret.

use rsauth::vault::{
    DataKey as VaultKey, KdfParams as VaultKdf, Kid, Legacy, RecoveryKey, Secret, Slot, SlotKind,
    VaultError,
};
use unicode_normalization::UnicodeNormalization;
use zeroize::Zeroizing;

use crate::encoding::encode;
use crate::error::CryptoError;
use crate::kdf::KdfParams;
use crate::key::DataKey;
use crate::keyring::{Keyring, PassphraseWrap, Wrap};

/// The scheme of slots that hold a keyring wrap.
pub const SCHEME: &str = "taskies/keyring/v1";

/// The label of a moved passphrase wrap.
pub const PASSPHRASE_LABEL: &str = "Passphrase";
/// The label of a moved recovery wrap.
pub const RECOVERY_LABEL: &str = "Recovery key";

/// The largest Argon2 memory (KiB) and passes a legacy slot may ask for: the vault's bounds,
/// tighter than the keyring's, so a server cannot make a device hang on a made-up slot.
const MAX_MEMORY: u32 = 128 * 1024;
const MAX_PASSES: u32 = 16;

/// `nonce.ciphertext`, the vault's wrap form.
fn join(nonce: &str, ct: &str) -> String {
    format!("{nonce}.{ct}")
}

fn split(wrap: &str) -> Result<(&str, &str), VaultError> {
    wrap.split_once('.')
        .ok_or_else(|| VaultError::Invalid("wrap: expected nonce.ciphertext".to_owned()))
}

/// The two slots that carry an enabled keyring's wraps into the vault, with the ids given.
pub fn slots(
    keyring: &Keyring,
    passphrase_id: String,
    recovery_id: String,
) -> Result<Vec<Slot>, CryptoError> {
    keyring.check()?;
    let (Some(passphrase), Some(recovery)) = (&keyring.passphrase, &keyring.recovery) else {
        return Err(CryptoError::invalid("End-to-end encryption is off."));
    };
    let kdf = &passphrase.kdf;
    Ok(vec![
        Slot {
            id: passphrase_id,
            kind: SlotKind::Passphrase,
            scheme: SCHEME.to_owned(),
            label: PASSPHRASE_LABEL.to_owned(),
            wrap: join(&passphrase.nonce, &passphrase.ct),
            kdf: Some(VaultKdf {
                alg: kdf.alg.clone(),
                m: kdf.m,
                t: kdf.t,
                p: kdf.p,
                salt: kdf.salt.clone(),
            }),
            prf_salt: None,
            credential_id: None,
            rp_id: None,
        },
        Slot {
            id: recovery_id,
            kind: SlotKind::RecoveryKey,
            scheme: SCHEME.to_owned(),
            label: RECOVERY_LABEL.to_owned(),
            wrap: join(&recovery.nonce, &recovery.ct),
            kdf: None,
            prf_salt: None,
            credential_id: None,
            rp_id: None,
        },
    ])
}

/// Opens [`SCHEME`] slots: the keyring's AEAD wraps, which bind the key id (and, for the
/// passphrase, the Argon2 parameters), so a server cannot build a slot that yields a key of
/// its own.
pub struct KeyringScheme;

fn wrong(error: CryptoError) -> VaultError {
    match error {
        CryptoError::WrongPassphrase | CryptoError::WrongRecoveryKey => VaultError::WrongSecret,
        other => VaultError::Invalid(other.to_string()),
    }
}

impl Legacy for KeyringScheme {
    fn scheme(&self) -> &str {
        SCHEME
    }

    fn open(&self, kid: &Kid, slot: &Slot, secret: &Secret<'_>) -> Result<VaultKey, VaultError> {
        // The keyring's associated data binds the key id as its base64url text.
        let kid = encode(kid.bytes());
        let (nonce, ct) = split(&slot.wrap)?;
        let key = match (slot.kind, secret) {
            (SlotKind::Passphrase, Secret::Passphrase(passphrase)) => {
                let kdf = slot
                    .kdf
                    .as_ref()
                    .ok_or_else(|| VaultError::Invalid("kdf: missing".to_owned()))?;
                if kdf.m > MAX_MEMORY || kdf.t > MAX_PASSES {
                    return Err(VaultError::Invalid("kdf: out of range".to_owned()));
                }
                let wrap = PassphraseWrap {
                    kdf: KdfParams {
                        alg: kdf.alg.clone(),
                        m: kdf.m,
                        t: kdf.t,
                        p: kdf.p,
                        salt: kdf.salt.clone(),
                    },
                    nonce: nonce.to_owned(),
                    ct: ct.to_owned(),
                };
                let normal = Zeroizing::new(passphrase.nfc().collect::<String>());
                Keyring::open_passphrase(&kid, &wrap, &normal).map_err(wrong)?
            }
            (SlotKind::RecoveryKey, Secret::RecoveryKey(recovery)) => {
                let wrap = Wrap {
                    nonce: nonce.to_owned(),
                    ct: ct.to_owned(),
                };
                Keyring::open_recovery(&kid, &wrap, &recovery_key(recovery)).map_err(wrong)?
            }
            _ => return Err(VaultError::WrongSecret),
        };
        Ok(VaultKey::new(*key.bytes()))
    }
}

fn recovery_key(recovery: &RecoveryKey) -> DataKey {
    DataKey::new(*recovery.bytes())
}
