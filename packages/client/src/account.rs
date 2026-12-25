//! The signed-in account on this device, and its records.

use rsauth::vault::{Keys, Standing};
use serde::{Deserialize, Serialize};
use taskies_tools::rpc::{Call, Outcome};
use zeroize::Zeroize;

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};
use crate::lists::Seen;
use crate::records::Cache;
use crate::sync;

/// What a device keeps, in a store for secrets: the server, the session token, and, for an account
/// with end-to-end encryption, the unlocked data key and the highest vault epoch seen.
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
    /// The highest vault epoch a key of this device checked, kept after `lock`, so an older copy
    /// is noticed as a rollback and a hidden vault as such. 0 when this device never unlocked,
    /// or the person confirmed that encryption was turned off.
    #[serde(default)]
    pub epoch: i64,
    /// The highest revision of the account's sharing key this device opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sharing: Option<Seen>,
}

impl Profile {
    /// The data key this device keeps, unless it is locked.
    pub fn held(&self) -> BridgeResult<Option<Keys>> {
        self.keys
            .as_deref()
            .map(Keys::import)
            .transpose()
            .map_err(|_| BridgeError::Locked)
    }

    /// True when this device unlocked a vault for the account, locked now or not.
    pub fn encrypted(&self) -> bool {
        self.epoch > 0
    }
}

impl std::fmt::Debug for Profile {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Profile")
            .field("server", &self.server)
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

/// Checks the account's vault against what this device knows, and returns the key of its records,
/// `None` without end-to-end encryption. `true` when `profile` learned a newer epoch and has to be
/// saved.
pub async fn check(server: &impl Api, profile: &mut Profile) -> BridgeResult<(Option<Keys>, bool)> {
    let held = profile.held()?;
    // A locked device answers without asking the server.
    if held.is_none() && profile.encrypted() {
        return Err(BridgeError::Locked);
    }
    let header = sync::vault(server, &profile.token).await?;
    let standing = sync::standing(
        server,
        &profile.token,
        held.as_ref(),
        profile.epoch,
        header.as_ref(),
    )
    .await?;
    let keys = match (standing, held) {
        (Standing::Off, _) => None,
        (Standing::Unlocked, Some(keys)) => Some(keys),
        // The key was replaced on another device or ended, or this one never unlocked.
        (_, Some(_)) => return Err(BridgeError::KeyChanged),
        (_, None) => return Err(BridgeError::Locked),
    };
    let newer = header.filter(|header| header.epoch > profile.epoch);
    if let Some(header) = &newer {
        profile.epoch = header.epoch;
    }
    Ok((keys, newer.is_some()))
}

/// The records of one account, in memory, with the server and the session they were pulled with.
#[derive(Default)]
pub struct Account(Option<Held>);

struct Held {
    server: String,
    token: String,
    cache: Cache,
}

impl Account {
    /// Runs a tool on the records, under the key that [`check`] returned. `true` when `profile`
    /// changed and has to be saved.
    pub async fn run(
        &mut self,
        server: &impl Api,
        profile: &mut Profile,
        keys: Option<Keys>,
        call: &Call,
    ) -> BridgeResult<(Outcome, bool)> {
        let kid = keys.as_ref().map(|keys| keys.kid().to_string());
        let held = match self.0.take().filter(|held| {
            held.server == profile.server && held.token == profile.token && held.cache.kid() == kid
        }) {
            Some(held) => held,
            None => Held {
                server: profile.server.clone(),
                token: profile.token.clone(),
                cache: match keys {
                    Some(keys) => sync::sealed(server, &profile.token, keys).await?,
                    None => Cache::plain(),
                },
            },
        };
        let cache = &mut self.0.insert(held).cache;
        cache.sharing.clone_from(&profile.sharing);
        let outcome = sync::run(server, &profile.token, cache, call).await?;
        let newer = cache.sharing != profile.sharing;
        profile.sharing.clone_from(&cache.sharing);
        Ok((outcome, newer))
    }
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
            epoch: 3,
            sharing: None,
        };
        let text = format!("{profile:?}");
        assert!(!text.contains("secret-token"));
        assert!(!text.contains("kid.key"));
    }
}
