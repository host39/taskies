//! The account's key vault (rsauth ADR-007): unlocking it with a passphrase or recovery key.

use rsauth::vault::{Header, Keys, Legacy, RecoveryKey, Secret, SlotKind, unlock};
use taskies_crypto::legacy::KeyringScheme;

use crate::error::{BridgeError, BridgeResult};

/// The vault handlers for slots in older formats: the passphrase and recovery slots that
/// accounts moved from Taskies' own keyring carry (`docs/e2ee.md`).
fn schemes() -> Vec<&'static dyn Legacy> {
    vec![&KeyringScheme]
}

/// What the person typed to unlock.
pub enum Unlock<'a> {
    Passphrase(&'a str),
    Recovery(&'a str),
}

/// Opens the vault with the first slot of the matching kind that the secret unlocks, and
/// returns the keys and that slot's id. `unlock` checks the vault's seal with the key it opened,
/// and that the epoch is not below `seen`, the highest this device stored.
pub fn open(header: &Header, secret: &Unlock<'_>, seen: i64) -> BridgeResult<(Keys, String)> {
    let recovery;
    let (kind, secret) = match secret {
        Unlock::Passphrase(text) => (SlotKind::Passphrase, Secret::Passphrase(text)),
        Unlock::Recovery(text) => {
            recovery = RecoveryKey::parse(text)?;
            (SlotKind::RecoveryKey, Secret::RecoveryKey(&recovery))
        }
    };
    let slots: Vec<&str> = header
        .slots
        .iter()
        .filter(|slot| slot.kind == kind)
        .map(|slot| slot.id.as_str())
        .collect();
    if slots.is_empty() {
        return Err(BridgeError::NoSlot(format!(
            "This vault has no {} slot. Use another way to unlock, or add one in the Taskies app.",
            match kind {
                SlotKind::Passphrase => "passphrase",
                _ => "recovery key",
            }
        )));
    }
    let schemes = schemes();
    let mut last = BridgeError::WrongSecret;
    for id in slots {
        match unlock(header, id, &secret, Some(seen), &schemes) {
            Ok(keys) => return Ok((keys, id.to_owned())),
            Err(rsauth::vault::VaultError::WrongSecret) => {}
            Err(error) => last = error.into(),
        }
    }
    Err(last)
}

/// The key id of `keys`, as the vault and the record envelopes write it.
pub fn kid(keys: &Keys) -> String {
    let export = keys.export();
    export
        .split_once('.')
        .map(|(kid, _)| kid.to_owned())
        .unwrap_or_default()
}

/// The record key of `keys`: the same 32 bytes as the vault's data key.
pub fn record_key(keys: &Keys) -> taskies_crypto::DataKey {
    taskies_crypto::DataKey::new(*keys.key().bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rsauth::vault::{DataKey, Kid, new_id};

    fn source() -> impl FnMut(&mut [u8]) {
        let mut counter = 0u8;
        move |bytes: &mut [u8]| {
            for byte in bytes {
                counter = counter.wrapping_add(1);
                *byte = counter;
            }
        }
    }

    fn vault() -> (Keys, RecoveryKey, Header) {
        let mut source = source();
        let keys = Keys::new(DataKey::new([9; 32]), Kid::new([7; 16]));
        let recovery = RecoveryKey::generate(&mut source);
        let id = new_id(&mut source);
        let slot = keys
            .recovery(&mut source, &id, "Recovery key", &recovery)
            .expect("slot");
        let header = keys.create(vec![slot], 1).expect("vault").header();
        (keys, recovery, header)
    }

    #[test]
    fn a_recovery_key_unlocks() {
        let (keys, recovery, header) = vault();
        let (opened, _) = open(&header, &Unlock::Recovery(&recovery.format()), 0).expect("unlock");
        assert_eq!(opened.key().bytes(), keys.key().bytes());
        assert_eq!(kid(&opened), header.kid);
    }

    #[test]
    fn a_wrong_key_does_not() {
        let (_, _, header) = vault();
        let mut source = |bytes: &mut [u8]| bytes.fill(42);
        let other = RecoveryKey::generate(&mut source);
        assert!(matches!(
            open(&header, &Unlock::Recovery(&other.format()), 0),
            Err(BridgeError::WrongSecret)
        ));
        assert!(matches!(
            open(&header, &Unlock::Passphrase("long enough passphrase"), 0),
            Err(BridgeError::NoSlot(_))
        ));
    }

    #[test]
    fn slots_moved_from_the_keyring_open() {
        // `taskies-crypto` tests the scheme itself; the bridge only has to offer it.
        let schemes = schemes();
        assert!(
            schemes
                .iter()
                .any(|scheme| scheme.scheme() == taskies_crypto::legacy::SCHEME)
        );
    }
}
