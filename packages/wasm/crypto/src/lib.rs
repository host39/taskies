//! WebAssembly bindings to `taskies-crypto` (`docs/e2ee.md`) and to rsauth's OPAQUE client of
//! password sign-in (`opaque`, `docs/sync.md`), and the QR code of a new authenticator app's
//! setup link (`qr`).
//!
//! A module of its own: Argon2 and the cipher are only needed by Taskies accounts (password
//! sign-in and end-to-end encryption), so the web app loads it on demand. The typed wrapper is `ts/crypto.ts`
//! (`@taskies/wasm/crypto`). Keys cross the boundary as base64url strings; errors are thrown
//! as `Error`s whose `name` is the [`VaultError`] variant, so the app can tell a wrong
//! passphrase from damaged data.

mod data;
mod opaque;
mod qr;
mod ring;
mod sharing;
mod vault;

use js_sys::Error;
use rsauth::vault::VaultError;
use serde::Serialize;
use serde::de::DeserializeOwned;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// Randomness from the platform (`crypto.getRandomValues` in the browser).
fn system(bytes: &mut [u8]) {
    // The browser's generator does not fail; a platform without one cannot encrypt at all.
    getrandom::fill(bytes).expect("the platform has a secure random generator");
}

fn error_name(error: &VaultError) -> &'static str {
    match error {
        VaultError::WeakPassphrase(_) => "WeakPassphrase",
        VaultError::RecoveryTypo => "RecoveryTypo",
        VaultError::WrongSecret => "WrongSecret",
        VaultError::Seal => "Forged",
        VaultError::Rollback => "Rollback",
        VaultError::Unproven => "Unproven",
        VaultError::StartedOver => "StartedOver",
        VaultError::OnlyMyDevices => "OnlyMyDevices",
        VaultError::OtherKey => "OtherKey",
        VaultError::Restored => "Restored",
        VaultError::UnknownScheme(_) => "UnknownScheme",
        VaultError::UnknownVaultScheme(_) => "UnknownVaultScheme",
        VaultError::UnknownAlgorithm(_) => "UnknownAlgorithm",
        VaultError::MissingSlot => "MissingSlot",
        VaultError::Damaged => "Damaged",
        VaultError::NoPrf => "NoPrf",
        VaultError::StalePassword => "StalePassword",
        VaultError::Untrusted(_) => "Untrusted",
        VaultError::KeyChanged(_) => "KeyChanged",
        _ => "Invalid",
    }
}

fn thrown(error: VaultError) -> JsValue {
    let thrown = Error::new(&error.to_string());
    thrown.set_name(error_name(&error));
    if let VaultError::Untrusted(account) | VaultError::KeyChanged(account) = &error {
        // Setting a property of a fresh `Error` cannot fail.
        let _ = js_sys::Reflect::set(&thrown, &"account".into(), &account.into());
    }
    thrown.into()
}

fn invalid(message: impl std::fmt::Display) -> JsValue {
    thrown(VaultError::Invalid(message.to_string()))
}

fn read<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
    serde_wasm_bindgen::from_value(value).map_err(invalid)
}

fn write<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    value.serialize(&serializer).map_err(invalid)
}

/// The shortest passphrase of a vault slot, in characters: rsauth's minimum, which its client
/// library refuses below with `WeakPassphrase`.
const MIN_PASSPHRASE: usize = 12;

/// The shortest passphrase, in characters.
#[wasm_bindgen(js_name = passphraseMin)]
pub fn passphrase_min() -> usize {
    MIN_PASSPHRASE
}
