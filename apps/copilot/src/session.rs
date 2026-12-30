//! Signing in and unlocking with what the user entered in Copilot, and running a tool.
//!
//! A session that was ended in Taskies stays ended until the user signs in again.

use std::fmt;
use std::future::Future;

use http::Uri;
use serde::{Deserialize, Serialize};
use taskies_client::Memory;
use taskies_client::account::{self, Account};
use taskies_client::lists::Seen as SharingSeen;
use taskies_client::{Api, BridgeError, BridgeResult, Profile, signin, sync, vault};
use taskies_tools::rpc::{Call, Outcome};
use zeroize::Zeroizing;

/// The secrets the user enters, as the manifest names them.
const USERNAME: &str = "username";
const PASSWORD: &str = "password";
const EMAIL_CODE: &str = "email-code";
const CAPTCHA_RESPONSE: &str = "captcha-response";
const SECOND_FACTOR: &str = "second-factor";
const PASSPHRASE: &str = "passphrase";
/// The secret that holds the active [`Connection`].
const PROFILE: &str = "session";
/// The stored [`Known`], where a browser keeps it. It opens nothing: with it, somebody else's wrong
/// passwords do not lock this device out.
const DEVICE: &str = "device";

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

/// The address and the name the user typed determine the place, never a server's answer.
#[derive(Deserialize, Serialize)]
struct Connection {
    place: String,
    #[serde(flatten)]
    profile: Profile,
}

/// Stored at [`Memory::place`] separately from the session, so closing the browser or signing
/// out never makes a device trust the server again with an account closed to it.
#[derive(Default, Deserialize, Serialize)]
struct Seen {
    memory: Memory,
    sharing: Option<SharingSeen>,
}

/// The device token of the last sign-in, for its server and username.
#[derive(Deserialize, Serialize)]
struct Known {
    server: String,
    username: String,
    device: String,
}

#[derive(Default, Deserialize, Serialize)]
struct MailSignIn {
    device: Option<signin::KnownEmailDevice>,
    requests: Vec<signin::EmailRequest>,
}

impl MailSignIn {
    fn key(server: &str, email: &str) -> String {
        format!("mail.{}", Memory::place(server, &email.to_lowercase()))
    }

    async fn load(device: &impl Device, server: &str, email: &str) -> BridgeResult<Self> {
        let Some(text) = device.secret(&Self::key(server, email)).await? else {
            return Ok(Self::default());
        };
        let text = Zeroizing::new(text);
        serde_json::from_str(&text).map_err(|_| BridgeError::Tampered)
    }

    async fn save(&self, device: &impl Device, server: &str, email: &str) -> BridgeResult<()> {
        let text = Zeroizing::new(serde_json::to_string(self).map_err(|_| BridgeError::Tampered)?);
        device.keep(&Self::key(server, email), Some(&text)).await
    }
}

/// One device's connection to Taskies, with the records in memory.
#[derive(Default)]
pub struct Session {
    account: Account,
}

impl fmt::Debug for Session {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Session")
            .field("account", &self.account)
            .finish_non_exhaustive()
    }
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
        let (mut connection, export_key) = sign_in(device, server, address).await?;
        let typed = entered(device, PASSPHRASE).await?;
        let mut checked = account::check(server, &mut connection.profile).await;
        if matches!(checked, Err(BridgeError::Locked | BridgeError::KeyChanged))
            && (typed.is_some() || export_key.is_some())
        {
            let export_key = export_key.as_ref().map(|key| key.as_slice());
            let typed = typed.as_ref().map_or("", |typed| typed.as_str());
            checked = match unlock(server, &mut connection.profile, export_key, typed).await {
                Ok(()) => {
                    save(device, &connection).await?;
                    account::check(server, &mut connection.profile).await
                }
                Err(error) => Err(error),
            };
        }
        // Kept only while the server could not be asked.
        if typed.is_some() && !matches!(checked, Err(BridgeError::Network(_))) {
            device.keep(PASSPHRASE, None).await?;
        }
        if typed.is_some() && matches!(checked, Err(BridgeError::NotSetUp)) {
            device.keep(PROFILE, None).await?;
            signin::sign_out(server, &connection.profile.token).await;
            return Err(BridgeError::Usage(
                "The server has no vault for that passphrase or recovery key. Check your account in Taskies.".into(),
            ));
        }
        let (keys, newer) = checked?;
        if newer {
            save(device, &connection).await?;
        }
        let (outcome, newer) = self
            .account
            .run(server, &mut connection.profile, keys, call)
            .await?;
        if newer {
            save(device, &connection).await?;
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

/// Consume before making a request so a cancellation or a lost response cannot replay a code.
async fn take(device: &impl Device, name: &str) -> BridgeResult<Option<Zeroizing<String>>> {
    let value = entered(device, name).await?;
    if value.is_some() {
        device.keep(name, None).await?;
    }
    Ok(value)
}

/// The saved session, if it belongs to the server at `address`.
async fn load(device: &impl Device, address: &str) -> BridgeResult<Option<Connection>> {
    let Some(text) = device.secret(PROFILE).await?.map(Zeroizing::new) else {
        return Ok(None);
    };
    let saved: Option<Connection> = serde_json::from_str(&text).ok();
    Ok(saved.filter(|saved| saved.profile.server == address))
}

async fn save(device: &impl Device, connection: &Connection) -> BridgeResult<()> {
    let internal = |error: serde_json::Error| BridgeError::Internal(error.to_string());
    let profile = &connection.profile;
    if profile.memory.access().is_some() {
        let seen = Seen {
            memory: profile.memory.clone(),
            sharing: profile.sharing.clone(),
        };
        let text = serde_json::to_string(&seen).map_err(internal)?;
        device.write(&connection.place, &text).await?;
    }
    let text = Zeroizing::new(serde_json::to_string(connection).map_err(internal)?);
    device.keep(PROFILE, Some(&text)).await
}

/// A tool call never supplies credentials. Only the private fields in Copilot's settings can
/// request a mail, open a session or authorize its second step.
async fn sign_in(
    device: &impl Device,
    server: &impl Api,
    address: &str,
) -> BridgeResult<(Connection, Option<Zeroizing<Vec<u8>>>)> {
    let saved = load(device, address).await?;
    let second = take(device, SECOND_FACTOR).await?;
    let email = take(device, EMAIL_CODE).await?;
    let password = take(device, PASSWORD).await?;
    let username = entered(device, USERNAME)
        .await?
        .ok_or(BridgeError::SignedOut)?;
    let username = username.trim();
    let place = Memory::place(address, username);
    if password.is_none() && email.is_none() && second.is_none() {
        let current = saved
            .filter(|saved| saved.place == place)
            .ok_or(BridgeError::SignedOut)?;
        return Ok((current, None));
    }
    let second = second.as_ref().map(|value| value.as_str());
    let (session, export_key) = match (password, email) {
        (Some(password), None) => {
            let signed = by_password(device, server, address, username, &password, second).await?;
            (signed.session, Some(signed.export_key))
        }
        (None, Some(code)) if code.trim().eq_ignore_ascii_case("SEND") => {
            let mut mail = MailSignIn::load(device, address, username).await?;
            let proof = take(device, CAPTCHA_RESPONSE).await?;
            let request = signin::request_email(
                server,
                username,
                mail.device.as_ref(),
                proof.as_ref().map(|value| value.as_str()),
                AGENT,
            )
            .await?;
            mail.requests
                .retain(|request| request.current(server.now()));
            mail.requests.insert(0, request);
            mail.requests.truncate(2);
            mail.save(device, address, username).await?;
            return Err(BridgeError::Usage(
                "Check your email. Enter the complete code and any second factor, then try again."
                    .into(),
            ));
        }
        (None, Some(code)) => {
            let mail = MailSignIn::load(device, address, username).await?;
            let code = code.trim();
            let earlier = code
                .split_once(char::is_whitespace)
                .filter(|(word, _)| word.eq_ignore_ascii_case("PREVIOUS"))
                .map(|(_, code)| code);
            let request = mail
                .requests
                .get(usize::from(earlier.is_some()))
                .ok_or_else(|| {
                    BridgeError::Usage(
                        "No matching email request. Request a fresh code with SEND.".into(),
                    )
                })?;
            let session = signin::email(
                server,
                username,
                earlier.unwrap_or(code),
                request,
                AGENT,
                second,
            )
            .await?;
            (session, None)
        }
        (None, None) => return Err(BridgeError::SecondStep),
        (Some(_), Some(_)) => {
            return Err(BridgeError::Usage(
                "Enter either a password or an email code.".into(),
            ));
        }
    };
    let replaced = replace(device, server, address, place, saved, &session).await;
    if replaced.is_err() {
        signin::sign_out(server, &session.token).await;
    } else if let Some(email) = &session.email {
        let _ = remember_email_device(device, server, address, email, &session).await;
    }
    Ok((replaced?, export_key))
}

async fn remember_email_device(
    device: &impl Device,
    server: &impl Api,
    address: &str,
    email: &str,
    session: &signin::Session,
) -> BridgeResult<()> {
    let token = signin::known_email_device(server, session).await?;
    let mail = MailSignIn {
        device: Some(token),
        requests: Vec::new(),
    };
    mail.save(device, address, email).await
}

async fn by_password(
    device: &impl Device,
    server: &impl Api,
    address: &str,
    username: &str,
    password: &str,
    second: Option<&str>,
) -> BridgeResult<signin::SignedIn> {
    let name = username.to_lowercase();
    let known: Option<Known> = device
        .read(DEVICE)
        .await?
        .and_then(|text| serde_json::from_str(&text).ok());
    let known = known.filter(|known| known.server == address && known.username == name);
    let token = known.as_ref().map(|known| known.device.as_str());
    let signed =
        signin::password_with_code(server, username, password, token, AGENT, second).await?;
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
    Ok(signed)
}

async fn replace(
    device: &impl Device,
    server: &impl Api,
    address: &str,
    place: String,
    saved: Option<Connection>,
    signed: &signin::Session,
) -> BridgeResult<Connection> {
    let token = &signed.token;
    if signed.pending {
        return Err(BridgeError::Usage(
            "This account still waits for an administrator's approval.".into(),
        ));
    }
    let seen: Seen = match device.read(&place).await? {
        Some(text) => serde_json::from_str(&text).map_err(|_| BridgeError::Tampered)?,
        None => Seen::default(),
    };
    let previous = saved
        .as_ref()
        .filter(|saved| saved.place == place)
        .map(|saved| &saved.profile);
    let profile = Profile {
        server: address.to_owned(),
        token: token.to_string(),
        keys: previous.and_then(|saved| saved.keys.clone()),
        // The newer of the two: the profile's is gone after a sign-out, the stored one after a
        // browser dropped its storage.
        memory: match previous {
            Some(saved) if saved.memory.epoch() >= seen.memory.epoch() => saved.memory.clone(),
            _ => seen.memory,
        },
        sharing: seen.sharing,
    };
    // Only a new sign-in can create a vault. A typed vault secret means the user expects an
    // existing one, including on a device with no memory of it.
    if profile.memory.access().is_none() && entered(device, PASSPHRASE).await?.is_none() {
        sync::setup(server, token, &profile.memory).await?;
    }
    let connection = Connection { place, profile };
    save(device, &connection).await?;
    if let Some(saved) = &saved {
        signin::sign_out(server, &saved.profile.token).await;
    }
    Ok(connection)
}

async fn unlock(
    server: &impl Api,
    profile: &mut Profile,
    export_key: Option<&[u8]>,
    typed: &str,
) -> BridgeResult<()> {
    // Only an account that its own devices open comes here, so there is a vault to open.
    let header = sync::vault(server, &profile.token)
        .await?
        .ok_or(BridgeError::KeyChanged)?;
    let token = &profile.token;
    let seen = profile.memory.seen();
    let keys = vault::unlock(server, token, header, export_key, typed, seen).await?;
    profile.keys = Some(keys.export().to_string());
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
            enter("their Taskies username and password, or their email address and SEND in Email Code")
        }
        BridgeError::Locked | BridgeError::WrongSecret | BridgeError::RecoveryTypo => {
            enter("their encryption passphrase or a recovery key")
        }
        BridgeError::KeyChanged | BridgeError::StartedOver => format!(
            "{error} Nothing was read or written. If the user replaced the key or started over, they choose Forget on This Device for this plugin in Copilot's settings and set it up again."
        ),
        BridgeError::SecondStep => "Enter an authenticator or unused recovery code together with the password or a fresh email code in Copilot’s plugin settings, never in the chat.".into(),
        BridgeError::Usage(_) => format!(
            "{error} Enter credentials in Copilot’s plugin settings, never in the chat."
        ),
        _ => error.to_string(),
    }
}
