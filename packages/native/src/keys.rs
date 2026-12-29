//! The OS protects both the device credential key and each unlocked account key (`docs/e2ee.md`, "Where a
//! Device Keeps the Key"): the Secret Service on Linux, the keychain on macOS, the Credential
//! Manager on Windows, and on Android a file encrypted with a key of the Android Keystore. There
//! is no fallback: without a store every command fails, and the web app keeps the key in memory.

/// The service name of every entry.
const SERVICE: &str = "app.taskies";

const FAILED: &str = "The secret store of this device is not available.";

#[cfg(not(target_os = "android"))]
use keyring::{Entry, Error};
#[cfg(target_os = "android")]
use keyring_core::{Entry, Error};

#[cfg(not(target_os = "android"))]
fn entry(name: &str) -> Result<Entry, Error> {
    Entry::new(SERVICE, name)
}

/// Opens the store with an application context, for a run without an activity, which would
/// otherwise provide it.
#[cfg(target_os = "android")]
pub fn open(context: android_native_keyring_store::AndroidContext) -> Result<(), Error> {
    if keyring_core::get_default_store().is_none() {
        let store = android_native_keyring_store::Store::new_with_context(
            context,
            android_native_keyring_store::by_store::store::StoreConfig::default(),
        )?;
        keyring_core::set_default_store(store);
    }
    Ok(())
}

#[cfg(target_os = "android")]
fn entry(name: &str) -> Result<Entry, Error> {
    if keyring_core::get_default_store().is_none() {
        keyring_core::set_default_store(android_native_keyring_store::Store::new()?);
    }
    Entry::new(SERVICE, name)
}

pub(crate) fn load(name: &str) -> Result<Option<String>, Error> {
    match entry(name)?.get_password() {
        Ok(key) => Ok(Some(key)),
        Err(Error::NoEntry) => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn save(name: &str, key: &str) -> Result<(), Error> {
    entry(name)?.set_password(key)
}

pub(crate) fn remove(name: &str) -> Result<(), Error> {
    match entry(name)?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(error) => Err(error),
    }
}

/// Runs a store call on a blocking thread, since the system may ask the person to unlock it.
async fn call<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Error> + Send + 'static,
) -> Result<T, String> {
    match tauri::async_runtime::spawn_blocking(work).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => {
            tracing::warn!(error = %error, "native.keys.failed");
            Err(FAILED.to_owned())
        }
        Err(error) => {
            tracing::error!(error = %error, "native.keys.crashed");
            Err(FAILED.to_owned())
        }
    }
}

// The web view may manage account keys, never the key protecting the device database.
fn account_entry(entry: &str) -> Result<(), String> {
    if !entry.contains('|')
        || entry
            .to_ascii_lowercase()
            .starts_with(crate::store::credentials::PREFIX)
    {
        return Err(FAILED.to_owned());
    }
    Ok(())
}

#[tauri::command]
pub async fn key_load(entry: String) -> Result<Option<String>, String> {
    account_entry(&entry)?;
    call(move || load(&entry)).await
}

#[tauri::command]
pub async fn key_save(entry: String, key: String) -> Result<(), String> {
    account_entry(&entry)?;
    call(move || save(&entry, &key)).await
}

#[tauri::command]
pub async fn key_remove(entry: String) -> Result<(), String> {
    account_entry(&entry)?;
    call(move || remove(&entry)).await
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    /// Needs an unlocked Secret Service on the session bus (`packages/native/README.md`).
    #[test]
    #[ignore = "needs a Secret Service"]
    fn keeps_a_key_until_it_is_removed() {
        let name = format!("https://tasks.example.com|test-{}", std::process::id());
        assert_eq!(load(&name).unwrap(), None);
        save(&name, "first").unwrap();
        save(&name, "second").unwrap();
        assert_eq!(load(&name).unwrap().as_deref(), Some("second"));
        remove(&name).unwrap();
        remove(&name).unwrap();
        assert_eq!(load(&name).unwrap(), None);
    }
}
