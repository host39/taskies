//! The account's key vault (rsauth ADR-007): unlocking it on this device.

use std::fmt;

use http::Method;
use rsauth::vault::{Header, Keys, RecoveryKey, Secret, SlotKind};
use zeroize::Zeroizing;

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};

/// What the person typed to unlock.
pub enum Unlock<'a> {
    Passphrase(&'a str),
    Recovery(&'a str),
    /// The OPAQUE export key of the sign-in that just finished (rsauth ADR-016).
    Password(&'a [u8]),
}

impl fmt::Debug for Unlock<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Passphrase(_) => formatter.write_str("Passphrase(..)"),
            Self::Recovery(_) => formatter.write_str("Recovery(..)"),
            Self::Password(_) => formatter.write_str("Password(..)"),
        }
    }
}

/// Opens the vault with the first slot of the matching kind that the secret unlocks, and
/// returns the keys and that slot's id. rsauth checks the vault's seal with the key it opened,
/// and that the epoch is not below `seen` ([`rsauth::vault::Memory::seen`]).
pub fn open(
    header: &Header,
    secret: &Unlock<'_>,
    seen: Option<i64>,
) -> BridgeResult<(Keys, String)> {
    let recovery;
    let (kind, secret) = match secret {
        Unlock::Passphrase(text) => (SlotKind::Passphrase, Secret::Passphrase(text)),
        Unlock::Recovery(text) => {
            recovery = RecoveryKey::parse(text)?;
            (SlotKind::RecoveryKey, Secret::RecoveryKey(&recovery))
        }
        Unlock::Password(key) => (SlotKind::Password, Secret::Password(key)),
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
                SlotKind::Password => "sign-in password",
                _ => "recovery key",
            }
        )));
    }
    let mut last = BridgeError::WrongSecret;
    for id in slots {
        match rsauth::vault::unlock(header, id, &secret, seen) {
            Ok(keys) => return Ok((keys, id.to_owned())),
            Err(rsauth::vault::VaultError::WrongSecret) => {}
            Err(error) => last = error.into(),
        }
    }
    Err(last)
}

/// Opens the vault after a sign-in: with the password slot through the sign-in's `export_key`, else
/// with the passphrase or recovery key the person `typed`. [`BridgeError::Locked`] when it needs
/// one and none was typed.
pub async fn unlock(
    server: &impl Api,
    token: &str,
    header: Header,
    export_key: Option<&[u8]>,
    typed: &str,
    seen: Option<i64>,
) -> BridgeResult<Keys> {
    let mut opened = None;
    if let Some(export_key) = export_key
        && header.password().is_some()
    {
        match open(&header, &Unlock::Password(export_key), seen) {
            Ok(keys) => opened = Some(keys),
            Err(BridgeError::WrongSecret | BridgeError::Internal(_)) => {}
            Err(error) => return Err(error),
        }
    }
    let (keys, slot) = match opened {
        Some(opened) => opened,
        None if typed.trim().is_empty() => return Err(BridgeError::Locked),
        None => {
            let typed = Zeroizing::new(typed.trim().to_owned());
            server
                .compute(move || {
                    let unlock = if RecoveryKey::parse(&typed).is_ok() {
                        Unlock::Recovery(&typed)
                    } else {
                        Unlock::Passphrase(&typed)
                    };
                    open(&header, &unlock, seen)
                })
                .await??
        }
    };
    used(server, token, &slot).await;
    Ok(keys)
}

/// Lets the settings page show which slots are in use; failure changes nothing.
pub async fn used(server: &impl Api, token: &str, slot: &str) {
    let path = format!("api/auth/vault/slots/{slot}/used");
    let _ = server.send(Method::POST, &path, Some(token), None).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use rsauth::vault::{DataKey, Identity, Kid, new_id};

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
        let identity = Identity::generate(&mut source, "01890a5d-ac96-774b-bcce-b302099a8057")
            .expect("identity");
        let made = keys
            .create(&mut source, &identity, vec![slot], None, 1)
            .expect("vault");
        let header = Header {
            scheme: made.scheme,
            kid: made.kid,
            epoch: made.epoch,
            seal: made.seal,
            verifier: made.verifier,
            slots: made.slots,
        };
        (keys, recovery, header)
    }

    #[test]
    fn a_recovery_key_unlocks() {
        let (keys, recovery, header) = vault();
        let (opened, _) =
            open(&header, &Unlock::Recovery(&recovery.format()), None).expect("unlock");
        assert_eq!(opened.key().bytes(), keys.key().bytes());
        assert_eq!(opened.kid().to_string(), header.kid);
    }

    #[test]
    fn a_wrong_key_does_not() {
        let (_, _, header) = vault();
        let mut source = |bytes: &mut [u8]| bytes.fill(42);
        let other = RecoveryKey::generate(&mut source);
        assert!(matches!(
            open(&header, &Unlock::Recovery(&other.format()), None),
            Err(BridgeError::WrongSecret)
        ));
        assert!(matches!(
            open(&header, &Unlock::Passphrase("long enough passphrase"), None),
            Err(BridgeError::NoSlot(_))
        ));
    }
}
