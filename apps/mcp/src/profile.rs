//! Where the signed-in account ([`Profile`]) is kept on this device.
//!
//! It lives in the operating system's secret store (Keychain on macOS, Credential Manager on
//! Windows, Secret Service on Linux). With `TASKIES_MCP_STORE=file` it lives in a file only the
//! person's user can read instead, for machines without a secret store; that file holds the
//! data key in the clear, like the desktop app's local store.

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};

use serde::Serialize;
use taskies_client::{BridgeError, BridgeResult, Profile};
use zeroize::Zeroizing;

/// The secret store's service name.
const SERVICE: &str = "taskies-mcp";
/// Where the device tokens of earlier sign-ins are kept: no profile can have this name.
const DEVICES: &str = "sign-in.devices";

/// Where profiles are kept, one per name (`default` unless `--profile` says otherwise).
pub enum Store {
    Keychain(String),
    File(PathBuf),
}

impl fmt::Debug for Store {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Keychain(_) => formatter.write_str("Keychain(..)"),
            Self::File(_) => formatter.write_str("File(..)"),
        }
    }
}

impl Store {
    /// The store for profile `name`, chosen by `TASKIES_MCP_STORE` (`keychain` or `file`).
    pub fn open(name: &str) -> BridgeResult<Self> {
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(BridgeError::Usage(
                "A profile name uses letters, digits, '-' and '_' only.".into(),
            ));
        }
        match std::env::var("TASKIES_MCP_STORE").as_deref() {
            Ok("file") => {
                let folder = dirs::config_dir()
                    .ok_or_else(|| BridgeError::Store("no configuration folder".into()))?
                    .join("taskies-mcp");
                Ok(Self::File(folder.join(format!("{name}.json"))))
            }
            Ok("keychain") | Err(_) => Ok(Self::Keychain(name.to_owned())),
            Ok(other) => Err(BridgeError::Usage(format!(
                "TASKIES_MCP_STORE must be 'keychain' or 'file', not '{other}'."
            ))),
        }
    }

    pub fn load(&self) -> BridgeResult<Option<Profile>> {
        let Some(text) = self.read()? else {
            return Ok(None);
        };
        serde_json::from_str(&text)
            .map(Some)
            .map_err(|_| BridgeError::Store("the saved profile is damaged".into()))
    }

    pub fn save(&self, profile: &Profile) -> BridgeResult<()> {
        self.write(profile)
    }

    /// The device token of the last sign-in of `username` at `server`, from any profile.
    pub fn device(&self, server: &str, username: &str) -> Option<String> {
        self.devices().remove(&account(server, username))
    }

    /// Keeps a device token, also when the profile is removed.
    pub fn keep_device(&self, server: &str, username: &str, token: String) -> BridgeResult<()> {
        let mut devices = self.devices();
        devices.insert(account(server, username), token);
        self.beside().write(&devices)
    }

    fn devices(&self) -> BTreeMap<String, String> {
        let text = self.beside().read().ok().flatten();
        text.and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn beside(&self) -> Self {
        match self {
            Self::Keychain(_) => Self::Keychain(DEVICES.to_owned()),
            Self::File(path) => Self::File(path.with_file_name(format!("{DEVICES}.json"))),
        }
    }

    fn read(&self) -> BridgeResult<Option<Zeroizing<String>>> {
        let failed = |error: String| Err(BridgeError::Store(error));
        match self {
            Self::Keychain(name) => match entry(name)?.get_password() {
                Ok(text) => Ok(Some(Zeroizing::new(text))),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(error) => failed(error.to_string()),
            },
            Self::File(path) => match std::fs::read_to_string(path) {
                Ok(text) => Ok(Some(Zeroizing::new(text))),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => failed(error.to_string()),
            },
        }
    }

    fn write(&self, value: &impl Serialize) -> BridgeResult<()> {
        let text = serde_json::to_string(value)
            .map(Zeroizing::new)
            .map_err(|error| BridgeError::Internal(error.to_string()))?;
        match self {
            Self::Keychain(name) => entry(name)?
                .set_password(&text)
                .map_err(|error| BridgeError::Store(error.to_string())),
            Self::File(path) => write_private(path, &text),
        }
    }

    /// Removes the profile; a missing one is fine.
    pub fn remove(&self) -> BridgeResult<()> {
        match self {
            Self::Keychain(name) => match entry(name)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(error) => Err(BridgeError::Store(error.to_string())),
            },
            Self::File(path) => match std::fs::remove_file(path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(BridgeError::Store(error.to_string())),
            },
        }
    }
}

fn account(server: &str, username: &str) -> String {
    format!("{server} {}", username.to_lowercase())
}

fn entry(name: &str) -> BridgeResult<keyring::Entry> {
    keyring::Entry::new(SERVICE, name).map_err(|error| {
        BridgeError::Store(format!(
            "{error}. Without a secret store, set TASKIES_MCP_STORE=file"
        ))
    })
}

/// Writes `text` to `path` readable by the owner only (mode 0600 in a 0700 folder on Unix),
/// through a new temporary file of its own, so a crash never leaves half a profile and a file
/// planted at the temporary name is never followed.
fn write_private(path: &Path, text: &str) -> BridgeResult<()> {
    use std::io::Write;

    let failed = |error: std::io::Error| BridgeError::Store(error.to_string());
    if let Some(folder) = path.parent() {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(folder).map_err(failed)?;
    }
    let mut suffix = [0u8; 8];
    getrandom::fill(&mut suffix).map_err(|error| BridgeError::Store(error.to_string()))?;
    let suffix: String = suffix.iter().map(|byte| format!("{byte:02x}")).collect();
    let temporary = path.with_extension(format!("{suffix}.tmp"));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&temporary).and_then(|mut file| {
        file.write_all(text.as_bytes())?;
        file.sync_all()
    });
    if let Err(error) = written.and_then(|()| std::fs::rename(&temporary, path)) {
        let _ = std::fs::remove_file(&temporary);
        return Err(failed(error));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_plain() {
        assert!(Store::open("work-2").is_ok());
        assert!(Store::open("../etc").is_err());
        assert!(Store::open("").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn files_are_private() {
        use std::os::unix::fs::PermissionsExt;

        let folder = std::env::temp_dir().join(format!("taskies-mcp-{}", std::process::id()));
        let path = folder.join("default.json");
        let store = Store::File(path.clone());
        let mut profile = Profile::default();
        profile.server = "https://example.com".into();
        profile.token = "t".into();
        store.save(&profile).expect("save");
        let mode = std::fs::metadata(&path).expect("file").permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(store.load().expect("load").expect("profile").token, "t");
        let kept = store.keep_device(&profile.server, "Alice", "d".into());
        kept.expect("kept");
        store.remove().expect("remove");
        assert!(store.load().expect("load").is_none());
        let device = |server, username| store.device(server, username);
        assert_eq!(device("https://example.com", "alice").as_deref(), Some("d"));
        assert_eq!(device("https://other.example", "alice"), None);
        assert_eq!(device("https://example.com", "bob"), None);
        let _ = std::fs::remove_dir_all(folder);
    }
}
