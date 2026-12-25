//! Signing in and unlocking with what the user entered in Copilot, and running a tool.
//!
//! The password and the passphrase are used once and forgotten. A session that was ended in Taskies
//! therefore stays ended until the user enters the password again.

use std::future::Future;

use http::Uri;
use serde::{Deserialize, Serialize};
use taskies_client::account::{self, Account};
use taskies_client::lists::Seen as SharingSeen;
use taskies_client::{Api, BridgeError, BridgeResult, Profile, signin, sync, vault};
use taskies_tools::rpc::{Call, Outcome};
use zeroize::Zeroizing;

/// The secrets the user enters, as the manifest names them.
const USERNAME: &str = "username";
const PASSWORD: &str = "password";
const PASSPHRASE: &str = "passphrase";
/// The secret that holds the [`Profile`].
const PROFILE: &str = "session";
/// The stored [`Seen`]. It is no secret, and a browser forgets those.
const SEEN: &str = "seen";
/// The stored [`Known`], where a browser keeps it. It opens nothing: with it, somebody else's wrong
/// passwords do not lock this device out.
const DEVICE: &str = "device";

const NOT_ENCRYPTED: &str = "The user entered an encryption passphrase, but the server says that this account has no encryption. Nothing was read or written. Ask the user to check the account in the Taskies app. If it has no encryption, they enter only their password for this plugin in Copilot's settings.";

/// How the account's session list shows this plugin.
pub const AGENT: &str = concat!("Taskies in Copilot/", env!("CARGO_PKG_VERSION"));

/// What the plugin keeps on the device.
pub trait Device: Sync {
    /// Reads from the system's secure storage.
    fn secret(&self, key: &str) -> impl Future<Output = BridgeResult<Option<String>>> + Send;
    /// Writes to the system's secure storage; `None` deletes.
    fn keep(&self, key: &str, value: Option<&str>)
    -> impl Future<Output = BridgeResult<()>> + Send;
    /// Reads from storage that is not encrypted.
    fn read(&self, key: &str) -> impl Future<Output = BridgeResult<Option<String>>> + Send;
    fn write(&self, key: &str, value: &str) -> impl Future<Output = BridgeResult<()>> + Send;
}

/// The highest vault epoch this device saw on a server, so that an encrypted account is never
/// taken for a plain one, or an older vault for the current one.
#[derive(Default, Deserialize, Serialize)]
struct Seen {
    server: String,
    epoch: i64,
    sharing: Option<SharingSeen>,
}

/// The device token of the last sign-in, for its server and username.
#[derive(Deserialize, Serialize)]
struct Known {
    server: String,
    username: String,
    device: String,
}

/// One device's connection to Taskies, with the records in memory.
#[derive(Default)]
pub struct Session {
    account: Account,
}

impl Session {
    /// Runs a tool on the account at `address`, which `server` talks to.
    pub async fn call(
        &mut self,
        device: &impl Device,
        server: &impl Api,
        address: &str,
        call: &Call,
    ) -> BridgeResult<Outcome> {
        let result = self.run(device, server, address, call).await;
        if matches!(result, Err(BridgeError::Expired)) {
            self.account = Account::default();
            device.keep(PROFILE, None).await?;
        }
        result
    }

    async fn run(
        &mut self,
        device: &impl Device,
        server: &impl Api,
        address: &str,
        call: &Call,
    ) -> BridgeResult<Outcome> {
        let saved = load(device, address).await?;
        let (mut profile, export_key) = match entered(device, PASSWORD).await? {
            Some(password) => {
                let (profile, key) = sign_in(device, server, address, saved, &password).await?;
                (profile, Some(key))
            }
            None => (saved.ok_or(BridgeError::SignedOut)?, None),
        };
        let typed = entered(device, PASSPHRASE).await?;
        let mut checked = account::check(server, &mut profile).await;
        if matches!(checked, Err(BridgeError::Locked | BridgeError::KeyChanged))
            && (typed.is_some() || export_key.is_some())
        {
            let export_key = export_key.as_ref().map(|key| key.as_slice());
            let typed = typed.as_ref().map_or("", |typed| typed.as_str());
            checked = match unlock(server, &mut profile, export_key, typed).await {
                Ok(()) => {
                    save(device, &profile).await?;
                    account::check(server, &mut profile).await
                }
                Err(error) => Err(error),
            };
        }
        // Kept only while the server could not be asked.
        if typed.is_some() && !matches!(checked, Err(BridgeError::Network(_))) {
            device.keep(PASSPHRASE, None).await?;
        }
        let (keys, newer) = checked?;
        // The user says that the account is encrypted, and only they can know: a first sign-in has
        // nothing to compare the server's answer with.
        if typed.is_some() && keys.is_none() {
            signin::sign_out(server, &profile.token).await;
            device.keep(PROFILE, None).await?;
            return Err(BridgeError::Usage(NOT_ENCRYPTED.into()));
        }
        if newer {
            save(device, &profile).await?;
        }
        let (outcome, newer) = self.account.run(server, &mut profile, keys, call).await?;
        if newer {
            save(device, &profile).await?;
        }
        Ok(outcome)
    }
}

/// The origin of an address, as a browser writes it: the server compares it with its own.
pub fn origin(address: &str) -> String {
    let uri: Uri = address.parse().unwrap_or_default();
    let (scheme, host) = (uri.scheme_str().unwrap_or_default(), uri.host());
    let host = host.unwrap_or_default().to_lowercase();
    match uri.port_u16() {
        Some(port) if !matches!((scheme, port), ("https", 443) | ("http", 80)) => {
            format!("{scheme}://{host}:{port}")
        }
        _ => format!("{scheme}://{host}"),
    }
}

/// What the user entered for `name`, if anything.
async fn entered(device: &impl Device, name: &str) -> BridgeResult<Option<Zeroizing<String>>> {
    let entered = device.secret(name).await?.map(Zeroizing::new);
    Ok(entered.filter(|text| !text.is_empty()))
}

/// The saved session, if it belongs to the server at `address`.
async fn load(device: &impl Device, address: &str) -> BridgeResult<Option<Profile>> {
    let Some(text) = device.secret(PROFILE).await?.map(Zeroizing::new) else {
        return Ok(None);
    };
    let profile: Option<Profile> = serde_json::from_str(&text).ok();
    Ok(profile.filter(|profile| profile.server == address))
}

async fn save(device: &impl Device, profile: &Profile) -> BridgeResult<()> {
    let internal = |error: serde_json::Error| BridgeError::Internal(error.to_string());
    if profile.epoch > 0 {
        let seen = Seen {
            server: profile.server.clone(),
            epoch: profile.epoch,
            sharing: profile.sharing.clone(),
        };
        let text = serde_json::to_string(&seen).map_err(internal)?;
        device.write(SEEN, &text).await?;
    }
    let text = Zeroizing::new(serde_json::to_string(profile).map_err(internal)?);
    device.keep(PROFILE, Some(&text)).await
}

/// Opens a session with the password the user entered, ends the one before, and returns OPAQUE's
/// export key, which may open the vault.
async fn sign_in(
    device: &impl Device,
    server: &impl Api,
    address: &str,
    saved: Option<Profile>,
    password: &str,
) -> BridgeResult<(Profile, Zeroizing<Vec<u8>>)> {
    let username = entered(device, USERNAME)
        .await?
        .ok_or(BridgeError::SignedOut)?;
    let username = username.trim();
    let name = username.to_lowercase();
    let known: Option<Known> = device
        .read(DEVICE)
        .await?
        .and_then(|text| serde_json::from_str(&text).ok());
    let known = known.filter(|known| known.server == address && known.username == name);
    let token = known.as_ref().map(|known| known.device.as_str());
    let signed = signin::password(server, username, password, token, AGENT).await;
    // Asked once: a wrong password that stays would lock the account.
    if !matches!(signed, Err(BridgeError::Network(_))) {
        device.keep(PASSWORD, None).await?;
    }
    let signed = signed?;
    if let Some(token) = &signed.device {
        let known = Known {
            server: address.to_owned(),
            username: name,
            device: token.clone(),
        };
        let text = serde_json::to_string(&known)
            .map_err(|error| BridgeError::Internal(error.to_string()))?;
        device.write(DEVICE, &text).await?;
    }
    let token = &signed.session.token;
    if signed.session.pending {
        signin::sign_out(server, token).await;
        return Err(BridgeError::Usage(
            "This account still waits for an administrator's approval.".into(),
        ));
    }
    if let Some(saved) = &saved {
        signin::sign_out(server, &saved.token).await;
    }
    let seen = device.read(SEEN).await?;
    let seen: Seen = seen
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    let seen = if seen.server == address {
        seen
    } else {
        Seen::default()
    };
    let profile = Profile {
        server: address.to_owned(),
        token: token.to_string(),
        keys: saved.as_ref().and_then(|saved| saved.keys.clone()),
        epoch: saved
            .as_ref()
            .map_or(0, |saved| saved.epoch)
            .max(seen.epoch),
        sharing: seen.sharing,
    };
    save(device, &profile).await?;
    Ok((profile, signed.export_key))
}

async fn unlock(
    server: &impl Api,
    profile: &mut Profile,
    export_key: Option<&[u8]>,
    typed: &str,
) -> BridgeResult<()> {
    // Without a vault there is nothing to unlock, and only the user can know why it is gone.
    let header = sync::vault(server, &profile.token)
        .await?
        .ok_or(BridgeError::KeyChanged)?;
    let epoch = header.epoch;
    let token = &profile.token;
    let keys = vault::unlock(server, token, header, export_key, typed, profile.epoch).await?;
    profile.keys = Some(keys.export().to_string());
    profile.epoch = epoch.max(profile.epoch);
    Ok(())
}

/// What went wrong, and what the user can do about it in Copilot.
pub fn advice(error: &BridgeError) -> String {
    let enter = |what: &str| {
        format!(
            "{error} Ask the user to open this plugin's tool server in Copilot's settings and enter {what} there, never in the chat."
        )
    };
    match error {
        BridgeError::SignedOut | BridgeError::Expired => {
            enter("their Taskies username and password")
        }
        BridgeError::Locked | BridgeError::WrongSecret | BridgeError::RecoveryTypo => {
            enter("their encryption passphrase or a recovery key")
        }
        BridgeError::KeyChanged => format!(
            "{error} Nothing was read or written. If the user replaced the key, they enter their encryption passphrase for this plugin in Copilot's settings. If they turned encryption off, they choose Forget on This Device there and set the plugin up again."
        ),
        BridgeError::SecondStep => {
            format!("{error} Accounts with two-factor authentication cannot use this plugin yet.")
        }
        _ => error.to_string(),
    }
}
