//! Bindings to the account's key vault (rsauth ADR-007, `docs/e2ee.md`), through rsauth's client
//! library. Headers and request bodies cross as the JSON the vault routes use; the data key
//! crosses as `{ kid, key }` (base64url), the shape the app caches and the record functions take.
//! Errors are thrown with the [`VaultError`] variant as `name`.

use js_sys::Error;
use rsauth::vault::{Header, Keys, Legacy, RecoveryKey, Secret, Slot, SlotKind, VaultError};
use serde::{Deserialize, Serialize};
use taskies_crypto::Keyring;
use taskies_crypto::legacy::{KeyringScheme, PASSPHRASE_LABEL, RECOVERY_LABEL, slots};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};
use zeroize::Zeroizing;

use crate::{fail, read, system, write};

const SCHEMES: [&dyn Legacy; 1] = [&KeyringScheme];

fn thrown(error: VaultError) -> JsValue {
    let name = match &error {
        VaultError::WeakPassphrase(_) => "WeakPassphrase",
        VaultError::RecoveryTypo => "RecoveryTypo",
        VaultError::WrongSecret => "WrongSecret",
        VaultError::Seal => "Forged",
        VaultError::Rollback => "Rollback",
        VaultError::UnknownScheme(_) => "UnknownScheme",
        VaultError::MissingSlot => "MissingSlot",
        VaultError::Damaged => "Damaged",
        _ => "Invalid",
    };
    let error = Error::new(&error.to_string());
    error.set_name(name);
    error.into()
}

fn invalid(message: &str) -> JsValue {
    thrown(VaultError::Invalid(message.to_owned()))
}

/// The data key as the app caches it.
#[derive(Deserialize, Serialize)]
struct Cached {
    kid: String,
    key: String,
}

fn cached(keys: &Keys) -> Result<Cached, JsValue> {
    let export = keys.export();
    let (kid, key) = export.split_once('.').ok_or_else(|| invalid("keys"))?;
    Ok(Cached {
        kid: kid.to_owned(),
        key: key.to_owned(),
    })
}

fn keys(value: JsValue) -> Result<Keys, JsValue> {
    let cached: Cached = read(value)?;
    let text = Zeroizing::new(format!("{}.{}", cached.kid, cached.key));
    Keys::import(&text).map_err(thrown)
}

fn header(value: JsValue) -> Result<Header, JsValue> {
    read(value)
}

fn new_id() -> String {
    rsauth::vault::new_id(&mut system)
}

/// Passphrases are typed as Unicode NFC by every device; the library normalizes too.
fn passphrase_slot(keys: &Keys, id: &str, passphrase: &str) -> Result<Slot, JsValue> {
    keys.passphrase(&mut system, id, PASSPHRASE_LABEL, passphrase)
        .map_err(thrown)
}

fn recovery_slot(keys: &Keys, id: &str, recovery: &RecoveryKey) -> Result<Slot, JsValue> {
    keys.recovery(&mut system, id, RECOVERY_LABEL, recovery)
        .map_err(thrown)
}

#[derive(Serialize)]
struct Created {
    vault: rsauth::vault::NewVault,
    keys: Cached,
    recovery: String,
}

/// Turns encryption on: a new data key, a vault with a passphrase slot and a recovery key slot
/// (the `POST /auth/vault` body) sealed for the start epoch `start`, the key to cache, and the
/// recovery key to show once.
#[wasm_bindgen(js_name = createVault)]
pub fn create_vault(passphrase: &str, start: f64) -> Result<JsValue, JsValue> {
    let start = first(start)?;
    let keys = Keys::generate(&mut system);
    let recovery = RecoveryKey::generate(&mut system);
    let slots = vec![
        passphrase_slot(&keys, &new_id(), passphrase)?,
        recovery_slot(&keys, &new_id(), &recovery)?,
    ];
    let vault = keys.create(slots, start).map_err(thrown)?;
    write(&Created {
        vault,
        keys: cached(&keys)?,
        recovery: recovery.format(),
    })
}

/// The `POST /auth/vault` body that moves an enabled keyring into a vault: the same key and key
/// id, the keyring's two wraps as legacy slots, sealed for the start epoch `start`. `keys` must
/// open the keyring's seal.
#[wasm_bindgen(js_name = moveKeyring)]
pub fn move_keyring(keyring: JsValue, held: JsValue, start: f64) -> Result<JsValue, JsValue> {
    let start = first(start)?;
    let keyring: Keyring = read(keyring)?;
    let keys = keys(held)?;
    let cached = cached(&keys)?;
    if cached.kid != keyring.kid {
        return Err(invalid("The key does not belong to this keyring."));
    }
    let key = taskies_crypto::DataKey::import(&cached.key).map_err(fail)?;
    keyring.verify(&key).map_err(fail)?;
    let slots = slots(&keyring, new_id(), new_id()).map_err(fail)?;
    write(&keys.create(slots, start).map_err(thrown)?)
}

/// The start epoch of a new vault, from JavaScript: a whole number from 1.
fn first(start: f64) -> Result<i64, JsValue> {
    match epoch(Some(start))? {
        Some(start) if start >= 1 => Ok(start),
        _ => Err(JsValue::from_str(
            "The start epoch must be a whole number from 1.",
        )),
    }
}

#[derive(Serialize)]
struct Unlocked {
    keys: Cached,
    /// The slot that opened, so the app can replace a legacy one.
    slot: String,
    legacy: bool,
}

fn opened(header: &Header, id: &str, keys: &Keys) -> Result<JsValue, JsValue> {
    let legacy = header
        .slots
        .iter()
        .any(|slot| slot.id == id && slot.scheme != rsauth::vault::SCHEME);
    write(&Unlocked {
        keys: cached(keys)?,
        slot: id.to_owned(),
        legacy,
    })
}

/// The data key from the passphrase (about a second of work), after the header's seal checked.
/// Throws `WrongSecret`, `Forged`, or `MissingSlot` when the vault has no passphrase.
#[wasm_bindgen(js_name = unlockPassphrase)]
pub fn unlock_passphrase(
    value: JsValue,
    passphrase: &str,
    seen: Option<f64>,
) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let seen = epoch(seen)?;
    let id = header
        .slots
        .iter()
        .find(|slot| slot.kind == SlotKind::Passphrase)
        .map(|slot| slot.id.clone())
        .ok_or_else(|| thrown(VaultError::MissingSlot))?;
    let keys = rsauth::vault::unlock(
        &header,
        &id,
        &Secret::Passphrase(passphrase),
        seen,
        &SCHEMES,
    )
    .map_err(thrown)?;
    opened(&header, &id, &keys)
}

/// The data key from a recovery key, tried on each recovery slot. Throws `RecoveryTypo` before
/// any decryption, `WrongSecret` when no slot opens.
#[wasm_bindgen(js_name = unlockRecovery)]
pub fn unlock_recovery(value: JsValue, text: &str, seen: Option<f64>) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let seen = epoch(seen)?;
    let recovery = RecoveryKey::parse(text).map_err(thrown)?;
    for slot in header
        .slots
        .iter()
        .filter(|slot| slot.kind == SlotKind::RecoveryKey)
    {
        match rsauth::vault::unlock(
            &header,
            &slot.id,
            &Secret::RecoveryKey(&recovery),
            seen,
            &SCHEMES,
        ) {
            Ok(keys) => return opened(&header, &slot.id, &keys),
            Err(VaultError::WrongSecret) => continue,
            Err(error) => return Err(thrown(error)),
        }
    }
    Err(thrown(VaultError::WrongSecret))
}

/// Checks a pulled header with the cached key: the seal (`Forged`) and that its epoch is not
/// below `seen`, the highest this device stored (`Rollback`).
#[wasm_bindgen(js_name = checkVault)]
pub fn check_vault(value: JsValue, held: JsValue, seen: f64) -> Result<(), JsValue> {
    keys(held)?
        .current(&header(value)?, seen as i64)
        .map_err(thrown)
}

/// The highest epoch this device stored, from JavaScript: `None` on a first read.
fn epoch(seen: Option<f64>) -> Result<Option<i64>, JsValue> {
    match seen {
        None => Ok(None),
        Some(value) if value.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&value) => {
            Ok(Some(value as i64))
        }
        Some(_) => Err(JsValue::from_str("The epoch must be a whole number.")),
    }
}

/// What to change in the vault's slots.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    /// A new passphrase: replaces the passphrase slot (keeping its id), or adds one.
    #[serde(default)]
    passphrase: Option<String>,
    /// Replaces this recovery slot with an `rsauth/v1` one of the same recovery key (after a
    /// legacy slot opened with it).
    #[serde(default)]
    rewrap_recovery: Option<RewrapRecovery>,
    /// Adds a new recovery key, shown once.
    #[serde(default)]
    new_recovery: bool,
    /// Slot ids to remove.
    #[serde(default)]
    remove: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RewrapRecovery {
    slot: String,
    recovery: String,
}

#[derive(Serialize)]
struct Edited {
    /// The `PATCH /auth/vault` body; it holds the proof, so keep it out of logs.
    change: rsauth::vault::Change,
    /// The header the server will store, to check the answer against.
    header: Header,
    #[serde(skip_serializing_if = "Option::is_none")]
    recovery: Option<String>,
}

/// A change of the vault's slots, sealed with the key after checking `header`.
#[wasm_bindgen(js_name = changeVault)]
pub fn change_vault(
    value: JsValue,
    held: JsValue,
    edit: JsValue,
    seen: Option<f64>,
) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let keys = keys(held)?;
    let edit: Edit = read(edit)?;
    let mut changes = keys.change(&header, epoch(seen)?);
    if let Some(passphrase) = &edit.passphrase {
        let passphrase = Zeroizing::new(passphrase.clone());
        match header
            .slots
            .iter()
            .find(|slot| slot.kind == SlotKind::Passphrase)
        {
            Some(slot) => changes = changes.replace(passphrase_slot(&keys, &slot.id, &passphrase)?),
            None => changes = changes.insert(passphrase_slot(&keys, &new_id(), &passphrase)?),
        }
    }
    if let Some(rewrap) = &edit.rewrap_recovery {
        let recovery = RecoveryKey::parse(&rewrap.recovery).map_err(thrown)?;
        changes = changes.replace(recovery_slot(&keys, &rewrap.slot, &recovery)?);
    }
    let mut shown = None;
    if edit.new_recovery {
        let recovery = RecoveryKey::generate(&mut system);
        changes = changes.insert(recovery_slot(&keys, &new_id(), &recovery)?);
        shown = Some(recovery.format());
    }
    for id in edit.remove {
        changes = changes.remove(id);
    }
    let (change, header) = changes.finish().map_err(thrown)?;
    write(&Edited {
        change,
        header,
        recovery: shown,
    })
}

/// The `POST /auth/vault/disable` body, after checking `header`.
#[wasm_bindgen(js_name = disableVault)]
pub fn disable_vault(value: JsValue, held: JsValue, seen: Option<f64>) -> Result<JsValue, JsValue> {
    write(
        &keys(held)?
            .disable(&header(value)?, epoch(seen)?)
            .map_err(thrown)?,
    )
}

/// The keyring record that says "off" for the cached key, pushed after the vault is removed.
#[wasm_bindgen(js_name = keyringOff)]
pub fn keyring_off(held: JsValue, now: f64) -> Result<JsValue, JsValue> {
    let cached = cached(&keys(held)?)?;
    let key = taskies_crypto::DataKey::import(&cached.key).map_err(fail)?;
    let keyring = Keyring::off(&key, &cached.kid, now as i64, &mut system).map_err(fail)?;
    write(&keyring)
}
