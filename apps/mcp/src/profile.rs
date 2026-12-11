//! The signed-in account on this device: the server, the session token, and, for an account
//! with end-to-end encryption, the unlocked data key and the highest vault epoch seen.
//!
//! It lives in the operating system's secret store (Keychain on macOS, Credential Manager on
//! Windows, Secret Service on Linux). With `TASKIES_MCP_STORE=file` it lives in a file only the
//! person's user can read instead, for machines without a secret store; that file holds the
//! data key in the clear, like the desktop app's local store.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use crate::error::{BridgeError, BridgeResult};

/// The secret store's service name.
const SERVICE: &str = "taskies-mcp";

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// The server's base URL.
    pub server: String,
    /// The rsauth session token.
    pub token: String,
    /// `Keys::export` of the vault's data key (`kid.key`), when the account is encrypted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<String>,
    /// The key id of the vault this device unlocked, kept after `lock`: while it is set, the
    /// account counts as encrypted, so nothing goes to the server in the clear, and a server
    /// that reports no vault is refused until the person confirms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kid: Option<String>,
    /// The highest vault epoch seen for the account, so an older copy is noticed as a rollback.
    /// Epochs rise for the life of the account, across vaults of new keys, so it stays when the
    /// key changes or encryption is turned off.
    #[serde(default)]
    pub epoch: i64,
}

impl Profile {
    /// True when this device unlocked a vault for the account, locked now or not.
    pub fn encrypted(&self) -> bool {
        self.kid.is_some()
    }
}

impl std::fmt::Debug for Profile {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Profile")
            .field("server", &self.server)
            .field("kid", &self.kid)
            .field("unlocked", &self.keys.is_some())
            .field("epoch", &self.epoch)
            .finish_non_exhaustive()
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        self.token.zeroize();
        if let Some(keys) = self.keys.as_mut() {
            keys.zeroize();
        }
    }
}

/// Where profiles are kept, one per name (`default` unless `--profile` says otherwise).
pub enum Store {
    Keychain(String),
    File(PathBuf),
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
        let mut text = match self {
            Self::Keychain(name) => match entry(name)?.get_password() {
                Ok(text) => text,
                Err(keyring::Error::NoEntry) => return Ok(None),
                Err(error) => return Err(BridgeError::Store(error.to_string())),
            },
            Self::File(path) => match std::fs::read_to_string(path) {
                Ok(text) => text,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(BridgeError::Store(error.to_string())),
            },
        };
        let profile = serde_json::from_str(&text)
            .map_err(|_| BridgeError::Store("the saved profile is damaged".into()));
        text.zeroize();
        profile.map(Some)
    }

    pub fn save(&self, profile: &Profile) -> BridgeResult<()> {
        let mut text = serde_json::to_string(profile)
            .map_err(|error| BridgeError::Internal(error.to_string()))?;
        let result = match self {
            Self::Keychain(name) => entry(name)?
                .set_password(&text)
                .map_err(|error| BridgeError::Store(error.to_string())),
            Self::File(path) => write_private(path, &text),
        };
        text.zeroize();
        result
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
    fn debug_hides_secrets() {
        let profile = Profile {
            server: "https://example.com/".into(),
            token: "secret-token".into(),
            keys: Some("kid.key".into()),
            kid: None,
            epoch: 3,
        };
        let text = format!("{profile:?}");
        assert!(!text.contains("secret-token"));
        assert!(!text.contains("kid.key"));
    }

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
        let profile = Profile {
            server: "https://example.com/".into(),
            token: "t".into(),
            keys: None,
            kid: None,
            epoch: 0,
        };
        store.save(&profile).expect("save");
        let mode = std::fs::metadata(&path).expect("file").permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(store.load().expect("load").expect("profile").token, "t");
        store.remove().expect("remove");
        assert!(store.load().expect("load").is_none());
        let _ = std::fs::remove_dir_all(folder);
    }
}
