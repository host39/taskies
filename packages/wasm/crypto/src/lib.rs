//! WebAssembly bindings to `taskies-crypto` (`docs/e2ee.md`) and to rsauth's OPAQUE client of
//! password sign-in (`opaque`, `docs/sync.md`), and the QR code of a new authenticator app's
//! setup link (`qr`).
//!
//! A module of its own: Argon2 and the cipher are only needed by Taskies accounts (password
//! sign-in and end-to-end encryption), so the web app loads it on demand. The typed wrapper is `ts/crypto.ts`
//! (`@taskies/wasm/crypto`). Keys cross the boundary as base64url strings; errors are thrown
//! as `Error`s whose `name` is the [`CryptoError`] variant, so the app can tell a wrong
//! passphrase from damaged data.

mod opaque;
mod qr;
mod vault;

use js_sys::Error;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use taskies_crypto::{CryptoError, DataKey, Envelope, Keyring, blob, kdf};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// Randomness from the platform (`crypto.getRandomValues` in the browser).
fn system(bytes: &mut [u8]) {
    // The browser's generator does not fail; a platform without one cannot encrypt at all.
    getrandom::fill(bytes).expect("the platform has a secure random generator");
}

fn fail(error: CryptoError) -> JsValue {
    let name = match &error {
        CryptoError::WrongPassphrase => "WrongPassphrase",
        CryptoError::WrongRecoveryKey => "WrongRecoveryKey",
        CryptoError::RecoveryTypo => "RecoveryTypo",
        CryptoError::WeakPassphrase(_) => "WeakPassphrase",
        CryptoError::Damaged => "Damaged",
        CryptoError::OtherKey => "OtherKey",
        CryptoError::Forged => "Forged",
        CryptoError::Invalid(_) => "Invalid",
    };
    let thrown = Error::new(&error.to_string());
    thrown.set_name(name);
    thrown.into()
}

fn invalid(message: impl std::fmt::Display) -> JsValue {
    fail(CryptoError::Invalid(message.to_string()))
}

fn read<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
    serde_wasm_bindgen::from_value(value).map_err(invalid)
}

fn write<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    value.serialize(&serializer).map_err(invalid)
}

fn key(value: &str) -> Result<DataKey, JsValue> {
    DataKey::import(value).map_err(fail)
}

#[derive(Serialize)]
struct Created {
    keyring: Keyring,
    key: String,
    recovery: String,
}

/// Turns encryption on: `{ keyring, key, recovery }`, with the data key as base64url and the
/// recovery key formatted for the user. Throws `WeakPassphrase` for short passphrases.
#[wasm_bindgen(js_name = createKeyring)]
pub fn create_keyring(passphrase: &str, now: f64) -> Result<JsValue, JsValue> {
    let created = Keyring::create(passphrase, now as i64, &mut system).map_err(fail)?;
    write(&Created {
        key: created.key.export(),
        recovery: created.recovery.to_string(),
        keyring: created.keyring,
    })
}

/// Checks a keyring's shape; throws `Invalid` with the reason.
#[wasm_bindgen(js_name = checkKeyring)]
pub fn check_keyring(keyring: JsValue) -> Result<(), JsValue> {
    read::<Keyring>(keyring)?.check().map_err(fail)
}

/// The data key, from the passphrase. Throws `WrongPassphrase` or `Forged`.
#[wasm_bindgen(js_name = unlockKeyring)]
pub fn unlock_keyring(keyring: JsValue, passphrase: &str) -> Result<String, JsValue> {
    let keyring: Keyring = read(keyring)?;
    keyring
        .unlock(passphrase)
        .map(|key| key.export())
        .map_err(fail)
}

/// The data key, from the recovery key. Throws `RecoveryTypo`, `WrongRecoveryKey` or `Forged`.
#[wasm_bindgen(js_name = recoverKeyring)]
pub fn recover_keyring(keyring: JsValue, recovery: &str) -> Result<String, JsValue> {
    let keyring: Keyring = read(keyring)?;
    keyring
        .recover(recovery)
        .map(|key| key.export())
        .map_err(fail)
}

/// True when the keyring's seal verifies with `key`.
#[wasm_bindgen(js_name = verifyKeyring)]
pub fn verify_keyring(keyring: JsValue, data_key: &str) -> Result<bool, JsValue> {
    let keyring: Keyring = read(keyring)?;
    Ok(keyring.verify(&key(data_key)?).is_ok())
}

/// The keyring with the data key wrapped under a new passphrase.
#[wasm_bindgen(js_name = rewrapKeyring)]
pub fn rewrap_keyring(
    keyring: JsValue,
    data_key: &str,
    passphrase: &str,
    now: f64,
) -> Result<JsValue, JsValue> {
    let keyring: Keyring = read(keyring)?;
    let next = keyring
        .rewrap(&key(data_key)?, passphrase, now as i64, &mut system)
        .map_err(fail)?;
    write(&next)
}

/// The keyring turned off, sealed with the data key.
#[wasm_bindgen(js_name = disableKeyring)]
pub fn disable_keyring(keyring: JsValue, data_key: &str, now: f64) -> Result<JsValue, JsValue> {
    let keyring: Keyring = read(keyring)?;
    let next = keyring
        .disable(&key(data_key)?, now as i64, &mut system)
        .map_err(fail)?;
    write(&next)
}

/// True when a record's data is an envelope (has an `e2ee` field).
#[wasm_bindgen(js_name = isEnvelope)]
pub fn is_envelope(data: JsValue) -> bool {
    read::<Value>(data).is_ok_and(|value| Envelope::claims(&value))
}

/// Encrypts a record's data; `size` is the encrypted file's size, for attachments.
#[wasm_bindgen(js_name = sealRecord)]
pub fn seal_record(
    data_key: &str,
    kid: &str,
    kind: &str,
    id: &str,
    data: JsValue,
    size: Option<f64>,
) -> Result<JsValue, JsValue> {
    let data: Value = read(data)?;
    let envelope = Envelope::seal(
        &key(data_key)?,
        kid,
        kind,
        id,
        &data,
        size.map(|size| size as u64),
        &mut system,
    )
    .map_err(fail)?;
    write(&envelope)
}

/// Decrypts a record's envelope. Throws `OtherKey`, `Damaged` or `Invalid`.
#[wasm_bindgen(js_name = openRecord)]
pub fn open_record(
    data_key: &str,
    kid: &str,
    kind: &str,
    id: &str,
    envelope: JsValue,
) -> Result<JsValue, JsValue> {
    let value: Value = read(envelope)?;
    let envelope = Envelope::parse(kind, &value).map_err(fail)?;
    let data = envelope
        .open(&key(data_key)?, kid, kind, id)
        .map_err(fail)?;
    write(&data)
}

/// The size of a file once encrypted.
#[wasm_bindgen(js_name = sealedSize)]
pub fn sealed_size(size: f64) -> f64 {
    blob::sealed_size(size as u64) as f64
}

/// Encrypts the bytes of attachment `id`.
#[wasm_bindgen(js_name = sealFile)]
pub fn seal_file(data_key: &str, kid: &str, id: &str, bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
    Ok(blob::seal(&key(data_key)?, kid, id, bytes, &mut system))
}

/// Decrypts the bytes of attachment `id`. Throws `Damaged`.
#[wasm_bindgen(js_name = openFile)]
pub fn open_file(data_key: &str, kid: &str, id: &str, bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
    blob::open(&key(data_key)?, kid, id, bytes).map_err(fail)
}

/// The shortest passphrase, in characters.
#[wasm_bindgen(js_name = passphraseMin)]
pub fn passphrase_min() -> usize {
    kdf::MIN_PASSPHRASE
}
