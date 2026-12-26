//! Bindings to the account's key vault (rsauth ADR-007, `docs/e2ee.md`), through rsauth's client
//! library. Headers and request bodies cross as the JSON the vault routes use; the data key
//! crosses as `{ kid, key }` (base64url), the shape the app caches and the record functions take.
//! Errors are thrown with the [`VaultError`] variant as `name`.
//!
//! Security keys and passkeys (rsauth ADR-012) cross as WebAuthn JSON: the options go to the
//! browser, and its credentials come back with the PRF result as base64url. The PRF output is the
//! slot's secret: it is read here and never returned, and nothing here sends a credential on.
//!
//! The sign-in password unlocks through its own slot (rsauth ADR-016), wrapped under a key from
//! OPAQUE's export key. The export key comes in as a `Uint8Array` that the call wipes: a mutable
//! slice is copied back to JavaScript when the call ends, so zeroing it here zeroes the caller's
//! array and this module's copy alike.

use js_sys::Error;
use rsauth::vault::encoding::{decode, encode};
use rsauth::vault::prf::{self, Credential, Setup, Target};
use rsauth::vault::{
    Current, DeviceKey, Header, Identity, Keys, Memory, RecoveryKey, RetiredKey, Secret, Slot,
    SlotKind, Standing, State, Trust, VaultError, check_rp_id,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};
use zeroize::{Zeroize, Zeroizing};

use crate::{invalid, read, system, thrown, write};

/// The label of a new passphrase slot.
const PASSPHRASE_LABEL: &str = "Passphrase";
/// The label of a new recovery key slot.
const RECOVERY_LABEL: &str = "Recovery key";
/// The label of a new password slot.
const PASSWORD_LABEL: &str = "Password";

/// The vault refuses a slot set of password slots only (rsauth ADR-016). rsauth reports it as a
/// plain `Invalid` message, so the check is made here, where it gets a name of its own.
fn only_password() -> JsValue {
    let error =
        Error::new("A password slot cannot be the only slot: add a recovery key or another slot.");
    error.set_name("OnlyPassword");
    error.into()
}

/// The data key as the app caches it.
#[derive(Deserialize, Serialize)]
pub(crate) struct Cached {
    kid: String,
    key: String,
}

pub(crate) fn cached(keys: &Keys) -> Result<Cached, JsValue> {
    let export = keys.export();
    let (kid, key) = export.split_once('.').ok_or_else(|| invalid("keys"))?;
    Ok(Cached {
        kid: kid.to_owned(),
        key: key.to_owned(),
    })
}

pub(crate) fn keys(value: JsValue) -> Result<Keys, JsValue> {
    import(&read(value)?)
}

fn import(cached: &Cached) -> Result<Keys, JsValue> {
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
}

/// The vault of an account's first sign-in, made without asking anything: a new data key and
/// sharing key, sealed to the server's public key `server` so the server can open the account
/// (the `POST /auth/vault` body), for the start epoch `start`, and the key to cache.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = createVault)]
pub fn create_vault(account: &str, server: &str, start: f64) -> Result<JsValue, JsValue> {
    let start = first(start)?;
    let keys = Keys::generate(&mut system);
    let identity = Identity::generate(&mut system, account).map_err(thrown)?;
    let vault = keys
        .create(&mut system, &identity, Vec::new(), Some(server), start)
        .map_err(thrown)?;
    write(&Created {
        vault,
        keys: cached(&keys)?,
    })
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
    /// The slot that opened, to record its last use.
    slot: String,
}

fn opened(id: &str, keys: &Keys) -> Result<JsValue, JsValue> {
    write(&Unlocked {
        keys: cached(keys)?,
        slot: id.to_owned(),
    })
}

/// The data key from the passphrase (about a second of work), after the header's seal checked.
/// Throws `WrongSecret`, `Forged`, or `MissingSlot` when the vault has no passphrase.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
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
    let keys = rsauth::vault::unlock(&header, &id, &Secret::Passphrase(passphrase), seen)
        .map_err(thrown)?;
    opened(&id, &keys)
}

/// The data key from a recovery key, tried on each recovery slot. Throws `RecoveryTypo` before
/// any decryption, `WrongSecret` when no slot opens.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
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
        match rsauth::vault::unlock(&header, &slot.id, &Secret::RecoveryKey(&recovery), seen) {
            Ok(keys) => return opened(&slot.id, &keys),
            Err(VaultError::WrongSecret) => continue,
            Err(error) => return Err(thrown(error)),
        }
    }
    Err(thrown(VaultError::WrongSecret))
}

/// The data key from the export key of the sign-in that just finished, through the vault's
/// password slot, after the header's seal checked. Wipes `export_key`. Throws `MissingSlot` when
/// the vault has no password slot, `StalePassword` when the slot was made with an earlier
/// password (a change or reset since).
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = unlockPassword)]
pub fn unlock_password(
    value: JsValue,
    export_key: &mut [u8],
    seen: Option<f64>,
) -> Result<JsValue, JsValue> {
    let opened = open_password(value, export_key, seen);
    export_key.zeroize();
    opened
}

fn open_password(value: JsValue, export_key: &[u8], seen: Option<f64>) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let seen = epoch(seen)?;
    let id = header
        .password()
        .map(|slot| slot.id.clone())
        .ok_or_else(|| thrown(VaultError::MissingSlot))?;
    let keys =
        rsauth::vault::unlock(&header, &id, &Secret::Password(export_key), seen).map_err(thrown)?;
    opened(&id, &keys)
}

/// A change that wraps the key under the password slot of `export_key` (the export key of a
/// sign-in or new password that just finished), sealed with the key after checking `header`:
/// it replaces the vault's password slot, keeping its id and label, or adds one. Wipes
/// `export_key`. The vault refuses a slot set of password slots only, so one always has company.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = passwordSlot)]
pub fn password_slot(
    value: JsValue,
    held: JsValue,
    export_key: &mut [u8],
    seen: Option<f64>,
) -> Result<JsValue, JsValue> {
    let edited = wrap_password(value, held, export_key, seen);
    export_key.zeroize();
    edited
}

fn wrap_password(
    value: JsValue,
    held: JsValue,
    export_key: &[u8],
    seen: Option<f64>,
) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let keys = keys(held)?;
    if header
        .slots
        .iter()
        .all(|slot| slot.kind == SlotKind::Password)
    {
        return Err(only_password());
    }
    let changes = keys.change(&header, epoch(seen)?);
    let changes = match header.password() {
        Some(slot) => {
            let label = if slot.label.is_empty() {
                PASSWORD_LABEL
            } else {
                &slot.label
            };
            changes.replace(
                keys.password(&mut system, &slot.id, label, export_key)
                    .map_err(thrown)?,
            )
        }
        None => changes.insert(
            keys.password(&mut system, &new_id(), PASSWORD_LABEL, export_key)
                .map_err(thrown)?,
        ),
    };
    let (change, header) = changes.finish().map_err(thrown)?;
    write(&Edited {
        change,
        header,
        recovery: None,
    })
}

/// Checks a pulled header with the cached key: the seal (`Forged`) and, with `seen`
/// (`Memory`'s, while only the person's devices can open the account), that its epoch is not
/// older (`Rollback`).
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = checkVault)]
pub fn check_vault(value: JsValue, held: JsValue, seen: Option<f64>) -> Result<(), JsValue> {
    keys(held)?
        .verify(&header(value)?, epoch(seen)?)
        .map_err(thrown)
}

/// The highest epoch this device stored, from JavaScript: `None` on a first read.
pub(crate) fn epoch(seen: Option<f64>) -> Result<Option<i64>, JsValue> {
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
    /// Adds a new recovery key, shown once.
    #[serde(default)]
    new_recovery: bool,
    /// Adds a security key slot (`docs/e2ee.md`, "Security Keys").
    #[serde(default)]
    security_key: Option<NewKey>,
    /// Slot ids to remove.
    #[serde(default)]
    remove: Vec<String>,
    /// Lets the server open the account again (rsauth ADR-029).
    #[serde(default)]
    open_to_server: Option<Opening>,
}

/// The server's public key and the account, for a server slot.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Opening {
    server: String,
    account: String,
}

/// A new security key slot: the credential the browser made with [`security_key_options`], and
/// a fresh assertion of it with [`evaluation_options`] (the unwrap before save of rsauth ADR-012).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewKey {
    label: String,
    rp_id: String,
    /// The salt [`security_key_options`] returned with the creation options.
    salt: String,
    created: Credential,
    asserted: Credential,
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
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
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
    let mut shown = None;
    if edit.new_recovery {
        let recovery = RecoveryKey::generate(&mut system);
        changes = changes.insert(recovery_slot(&keys, &new_id(), &recovery)?);
        shown = Some(recovery.format());
    }
    if let Some(key) = &edit.security_key {
        changes = changes.insert(key_slot(&keys, key)?);
    }
    for id in edit.remove {
        changes = changes.remove(id);
    }
    if let Some(opening) = edit.open_to_server {
        changes = changes
            .open_to_server(&mut system, &opening.server, &opening.account)
            .map_err(thrown)?;
    }
    let (change, header) = changes.finish().map_err(thrown)?;
    write(&Edited {
        change,
        header,
        recovery: shown,
    })
}

#[derive(Serialize)]
struct Stood {
    standing: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory: Option<Memory>,
}

fn memory(value: JsValue) -> Result<Memory, JsValue> {
    if value.is_undefined() || value.is_null() {
        return Ok(Memory::new());
    }
    read(value)
}

/// What this device does with the account's records ([`rsauth::vault::standing`]): `create`,
/// `ask_server`, `locked`, or `ready` with the memory to store before sending anything. `held`
/// is the key it has, `value` the vault and `retired` the account's retired keys. Throws
/// `Rollback`, `Forged`, `Unproven` or `StartedOver`: the device must send nothing.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen]
pub fn standing(
    held: JsValue,
    remembered: JsValue,
    value: JsValue,
    retired: JsValue,
) -> Result<JsValue, JsValue> {
    let held = (!held.is_undefined()).then(|| keys(held)).transpose()?;
    let header = (!value.is_undefined()).then(|| header(value)).transpose()?;
    let retired: Vec<RetiredKey> = read(retired)?;
    let remembered = memory(remembered)?;
    let standing = rsauth::vault::standing(held.as_ref(), &remembered, header.as_ref(), &retired);
    let (standing, memory) = match standing.map_err(thrown)? {
        Standing::Create => ("create", None),
        Standing::AskServer => ("ask_server", None),
        Standing::Locked => ("locked", None),
        Standing::Ready(memory) => ("ready", Some(memory)),
    };
    write(&Stood { standing, memory })
}

/// Where to keep what this device remembers of an account: the server's address and the
/// username as the person typed it.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = memoryPlace)]
pub fn memory_place(server: &str, username: &str) -> String {
    Memory::place(server, username)
}

/// A key pair made for one `POST /auth/vault/open`.
#[wasm_bindgen(js_name = DeviceKey)]
pub struct WasmDeviceKey(DeviceKey);

impl std::fmt::Debug for WasmDeviceKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WasmDeviceKey")
            .finish_non_exhaustive()
    }
}

impl Default for WasmDeviceKey {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen(js_class = DeviceKey)]
impl WasmDeviceKey {
    /// A new pair.
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(DeviceKey::generate(&mut system))
    }

    /// The body's `deviceKey`.
    #[wasm_bindgen(js_name = publicKey)]
    pub fn public_key(&self) -> String {
        self.0.public().to_owned()
    }

    /// The key from the server's answer, checked against the vault. Throws `OnlyMyDevices` when
    /// this device saw the account closed to the server.
    pub fn open(
        &self,
        remembered: JsValue,
        value: JsValue,
        account: &str,
        sealed: &str,
    ) -> Result<JsValue, JsValue> {
        let keys = self
            .0
            .open(&memory(remembered)?, &header(value)?, account, sealed)
            .map_err(thrown)?;
        write(&cached(&keys)?)
    }
}

/// The `PUT /auth/vault/server` body that gives the server its copy again, after checking that
/// `held` sealed `value` with a server slot in it.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = repairServerKey)]
pub fn repair_server_key(
    value: JsValue,
    held: JsValue,
    server: &str,
    account: &str,
) -> Result<JsValue, JsValue> {
    let repair = keys(held)?
        .repair(&mut system, &header(value)?, server, account)
        .map_err(thrown)?;
    write(&repair)
}

/// A key made to replace the account's, with its slots, before the vault changes.
#[derive(Deserialize, Serialize)]
struct Replacement {
    keys: Cached,
    slots: Vec<Slot>,
}

#[derive(Serialize)]
struct NewKeys {
    replacement: Replacement,
    recovery: String,
}

/// A new key with a passphrase slot and a recovery key slot (about a second of work), and the
/// recovery key to show once. Changes nothing until [`rotate_vault`].
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = newKeys)]
pub fn new_keys(passphrase: &str) -> Result<JsValue, JsValue> {
    let keys = Keys::generate(&mut system);
    let recovery = RecoveryKey::generate(&mut system);
    write(&NewKeys {
        replacement: Replacement {
            slots: vec![
                passphrase_slot(&keys, &new_id(), passphrase)?,
                recovery_slot(&keys, &new_id(), &recovery)?,
            ],
            keys: cached(&keys)?,
        },
        recovery: recovery.format(),
    })
}

#[derive(Serialize)]
struct Rotated {
    /// The `POST /auth/vault/rotate` body; it holds the proof, so keep it out of logs.
    rotation: rsauth::vault::Rotation,
    /// The header the server will store, to check the answer against.
    header: Header,
    /// For the switch to "Only my devices": the new sharing key and trust, to use once the
    /// server took the rotation.
    #[serde(skip_serializing_if = "Option::is_none")]
    sharing: Option<NewSharing>,
}

#[derive(Serialize)]
struct NewSharing {
    identity: Zeroizing<String>,
    trust: Trust,
}

/// The account's sharing state, which a new data key carries over.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Carried {
    identity: Zeroizing<String>,
    trust: Trust,
    revision: i64,
}

/// The request that replaces the vault's key `held` with `replacement` ([`new_keys`]), after
/// checking `value`. The old key goes along wrapped under the new one, so records that are not
/// encrypted again yet still open. Who can open the account stays: give `server`, the server's
/// public key, exactly while the server can.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = rotateVault)]
pub fn rotate_vault(
    value: JsValue,
    held: JsValue,
    replacement: JsValue,
    seen: Option<f64>,
    sharing: JsValue,
    server: Option<String>,
) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let carried: Carried = read(sharing)?;
    let identity = Identity::import(&carried.identity).map_err(thrown)?;
    let old = keys(held)?;
    let Replacement { keys: new, slots } = read(replacement)?;
    let current = Current {
        keys: &old,
        header: &header,
        seen: epoch(seen)?,
    };
    let state = State {
        identity: &identity,
        trust: &carried.trust,
        revision: carried.revision,
    };
    let (rotation, header) = import(&new)?
        .rotate(&mut system, current, slots, state, server.as_deref())
        .map_err(thrown)?;
    write(&Rotated {
        rotation,
        header,
        sharing: None,
    })
}

/// The switch to "Only my devices can open it" (rsauth ADR-029): a rotation that also replaces
/// the sharing key and drops the server's slot. `groups` are the groups the account manages; it
/// opened each of them before, and renews each one next.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = onlyMyDevices)]
pub fn only_my_devices(
    value: JsValue,
    held: JsValue,
    replacement: JsValue,
    seen: Option<f64>,
    sharing: JsValue,
    groups: Vec<String>,
) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let carried: Carried = read(sharing)?;
    let identity = Identity::import(&carried.identity).map_err(thrown)?;
    let old = keys(held)?;
    let Replacement { keys: new, slots } = read(replacement)?;
    let current = Current {
        keys: &old,
        header: &header,
        seen: epoch(seen)?,
    };
    let state = State {
        identity: &identity,
        trust: &carried.trust,
        revision: carried.revision,
    };
    let closing = import(&new)?
        .only_my_devices(&mut system, current, slots, state, &groups)
        .map_err(thrown)?;
    write(&Rotated {
        rotation: closing.rotation,
        header: closing.header,
        sharing: Some(NewSharing {
            identity: closing.identity.export(),
            trust: closing.trust,
        }),
    })
}

/// The security key slot of `key`, wrapped with the PRF output of its creation (or of the fresh
/// assertion when the platform evaluated none at creation) and opened again with the assertion's
/// output before it is sent, since some authenticators give another output after creation.
fn key_slot(keys: &Keys, key: &NewKey) -> Result<Slot, JsValue> {
    let created = key.created.created().map_err(thrown)?;
    let asserted = key.asserted.asserted().map_err(thrown)?;
    // The assertion must come from the new credential, or its output would wrap another key.
    if asserted.credential_id != created.credential_id {
        return Err(thrown(VaultError::WrongSecret));
    }
    let salt = decode(&key.salt, "salt").map_err(thrown)?;
    let target = Target::new(&created.credential_id, &salt).map_err(thrown)?;
    let output = created.output.as_ref().unwrap_or(&asserted.output);
    let slot = keys
        .security_key(
            &mut system,
            &new_id(),
            key.label.trim(),
            &target,
            output.bytes(),
            &key.rp_id,
        )
        .map_err(thrown)?;
    keys.confirm(&slot, &asserted.output.secret())
        .map_err(thrown)?;
    Ok(slot)
}

/// True when `value` can be a WebAuthn relying party id of a vault slot: a lowercase domain
/// with at least one dot, or `localhost`; never an IP address.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = isRpId)]
pub fn is_rp_id(value: &str) -> bool {
    check_rp_id(value).is_ok()
}

/// What the browser shows for a new security key.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeySetup {
    rp_id: String,
    rp_name: String,
    /// Stable per vault; only its hash leaves the device, as the credential's user handle.
    account: String,
    name: String,
    #[serde(default)]
    display: String,
}

#[derive(Serialize)]
struct KeyOptions {
    options: prf::CreationOptions,
    /// The new slot's PRF salt (not a secret), passed back with the credential.
    salt: String,
}

/// Creation options for a vault-only credential (`navigator.credentials.create`), asking for PRF
/// on a new salt and excluding the keys that already hold a slot of `header` at this relying
/// party.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = securityKeyOptions)]
pub fn security_key_options(value: JsValue, setup: JsValue) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let setup: KeySetup = read(setup)?;
    let salt = rsauth::vault::new_prf_salt(&mut system);
    let options = Setup::new(setup.rp_id, setup.rp_name, setup.account, setup.name)
        .display(setup.display)
        .exclude(&header.slots)
        .options(&mut system, &salt)
        .map_err(thrown)?;
    write(&KeyOptions {
        options,
        salt: encode(&salt),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Made {
    credential_id: String,
    /// Whether the platform evaluated PRF at creation; the output itself stays here.
    evaluated: bool,
}

/// Reads a new credential: its id, base64url. Throws `NoPrf` when the browser or the key has no
/// PRF, so the app refuses the key before asking for another touch.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = readCreated)]
pub fn read_created(credential: JsValue) -> Result<JsValue, JsValue> {
    let credential: Credential = read(credential)?;
    let created = credential.created().map_err(thrown)?;
    write(&Made {
        credential_id: encode(&created.credential_id),
        evaluated: created.output.is_some(),
    })
}

/// Request options (`navigator.credentials.get`) that evaluate a new credential's salt: the
/// fresh assertion that confirms the slot before it is saved.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = evaluationOptions)]
pub fn evaluation_options(
    rp_id: &str,
    credential_id: &str,
    salt: &str,
) -> Result<JsValue, JsValue> {
    let id = decode(credential_id, "credentialId").map_err(thrown)?;
    let salt = decode(salt, "salt").map_err(thrown)?;
    let target = Target::new(&id, &salt).map_err(thrown)?;
    write(&prf::request_options(&mut system, rp_id, &[target]).map_err(thrown)?)
}

/// Request options that unlock with any security key slot of `header` at `rp_id`: whichever key
/// the person touches evaluates its own slot's salt. Throws `MissingSlot` when no slot serves
/// this relying party.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = unlockOptions)]
pub fn unlock_options(value: JsValue, rp_id: &str) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let targets = Target::slots(rp_id, &header.slots).map_err(thrown)?;
    write(&prf::request_options(&mut system, rp_id, &targets).map_err(thrown)?)
}

/// The data key from an assertion of `unlockOptions`, after the header's seal checked. Throws
/// `NoPrf` without a PRF result, `MissingSlot` when the key holds no slot, `WrongSecret` when its
/// output does not open it.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = unlockSecurityKey)]
pub fn unlock_security_key(
    value: JsValue,
    credential: JsValue,
    seen: Option<f64>,
) -> Result<JsValue, JsValue> {
    let header = header(value)?;
    let credential: Credential = read(credential)?;
    let (keys, id) = prf::open(&header, &credential, epoch(seen)?).map_err(thrown)?;
    opened(&id, &keys)
}

/// A credential's JSON without its PRF result (`clientExtensionResults.prf`), for anything that
/// leaves the device.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = withoutPrf)]
pub fn without_prf(credential: JsValue) -> Result<JsValue, JsValue> {
    let mut credential: Value = read(credential)?;
    prf::strip(&mut credential);
    write(&credential)
}
