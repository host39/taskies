//! The signed-in account on this device, and its records.

use rsauth::vault::{Access, Keys, Memory};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use taskies_tools::rpc::{Call, Outcome};
use zeroize::Zeroize;

use crate::api::Api;
use crate::error::{BridgeError, BridgeResult};
use crate::lists::Seen;
use crate::records::Cache;
use crate::sync;

/// What a device keeps, in a store for secrets: the server, the session token, the data key once
/// it has it, and what it remembers of the account's vault.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// The server's base URL.
    pub server: String,
    /// The rsauth session token.
    pub token: String,
    /// `Keys::export` of the vault's data key (`kid.key`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<String>,
    /// The last vault this device checked (rsauth's `Memory`), kept after `lock`. Once it says
    /// that only the person's devices can open the account, the server is not believed again.
    #[serde(default, deserialize_with = "read_memory")]
    pub memory: Memory,
    /// The highest revision of the account's sharing key this device opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sharing: Option<Seen>,
}

fn read_memory<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Memory, D::Error> {
    let mut memory = Value::deserialize(deserializer)?;
    if let Some(access) = memory.get_mut("access")
        && access.as_str() == Some("only_my_devices")
    {
        *access = Value::String("end_to_end".to_owned());
    }
    serde_json::from_value(memory).map_err(serde::de::Error::custom)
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
}

impl std::fmt::Debug for Profile {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Profile")
            .field("server", &self.server)
            .field("unlocked", &self.keys.is_some())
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

/// Checks the account's vault against what this device knows, and returns the key of its records.
/// `true` when `profile` learned something and has to be saved.
pub async fn check(server: &impl Api, profile: &mut Profile) -> BridgeResult<(Keys, bool)> {
    let held = profile.held()?;
    let previous = held.as_ref().map(|keys| *keys.kid());
    let (keys, memory) = sync::follow(server, &profile.token, held, &profile.memory).await?;
    let changed = previous.as_ref() != Some(keys.kid());
    let learned = changed || memory != profile.memory;
    if changed {
        profile.keys.zeroize();
        profile.keys = Some(keys.export().to_string());
    }
    profile.memory = memory;
    Ok((keys, learned))
}

/// The records of one account, in memory, with the server and the session they were pulled with.
#[derive(Default)]
pub struct Account(Option<Held>);

impl std::fmt::Debug for Account {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Account")
            .field("loaded", &self.0.is_some())
            .finish_non_exhaustive()
    }
}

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
        keys: Keys,
        call: &Call,
    ) -> BridgeResult<(Outcome, bool)> {
        let access = profile.memory.access().unwrap_or(Access::EndToEnd);
        let held = match self.0.take().filter(|held| {
            held.server == profile.server
                && held.token == profile.token
                && held.cache.access() == access
                && held.cache.key().kid() == keys.kid()
        }) {
            Some(held) => held,
            None => Held {
                server: profile.server.clone(),
                token: profile.token.clone(),
                cache: {
                    let mut cache =
                        sync::sealed(server, &profile.token, keys, &profile.memory).await?;
                    cache.sharing.clone_from(&profile.sharing);
                    cache
                },
            },
        };
        let cache = &mut self.0.insert(held).cache;
        let outcome = match sync::run(server, &profile.token, cache, call).await {
            Err(BridgeError::Restored) if access == Access::Server => {
                // Both key reads precede the first push, so no write is repeated.
                *cache = sync::sealed(server, &profile.token, cache.key().clone(), &profile.memory)
                    .await?;
                sync::run(server, &profile.token, cache, call).await?
            }
            result => result?,
        };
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
            memory: Memory::new(),
            sharing: None,
        };
        let text = format!("{profile:?}");
        assert!(!text.contains("secret-token"));
        assert!(!text.contains("kid.key"));
    }
}
