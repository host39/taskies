//! The terminal commands: sign in and unlock, lock, sign out, status. They ask for secrets on
//! the terminal without echo and never print them.

use std::io::{BufRead, Write};

use hyper::Method;
use rsauth::base64url::{decode, encode};
use rsauth::opaque::{ClientError, Login as Opaque, Registration};
use rsauth::vault::Header;
use serde_json::json;
use zeroize::Zeroizing;

use crate::client::Server;
use crate::error::{BridgeError, BridgeResult};
use crate::profile::{Profile, Store};
use crate::vault::{self, Unlock};

/// Options of `login`.
pub struct Login {
    pub server: String,
    pub username: Option<String>,
    /// Paste a session token instead of a password (accounts that sign in with OpenID Connect
    /// or email).
    pub token: bool,
    pub recovery: bool,
    /// Accept a server that reports no vault for an account this device knew as encrypted.
    pub off: bool,
}

/// Writes a line for the person on stderr (stdout belongs to MCP).
pub fn say(text: &str) {
    let mut stderr = std::io::stderr();
    let _ = writeln!(stderr, "{text}");
}

fn ask(prompt: &str) -> BridgeResult<String> {
    let mut stderr = std::io::stderr();
    let _ = write!(stderr, "{prompt}");
    let _ = stderr.flush();
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut line)
        .map_err(|error| BridgeError::Usage(error.to_string()))?;
    Ok(line.trim().to_owned())
}

fn secret(prompt: &str) -> BridgeResult<Zeroizing<String>> {
    rpassword::prompt_password(prompt)
        .map(Zeroizing::new)
        .map_err(|error| BridgeError::Usage(format!("Could not read from the terminal: {error}")))
}

pub async fn login(store: &Store, name: &str, options: Login) -> BridgeResult<()> {
    let server = Server::new(&options.server)?;
    let token = if options.token {
        secret("Session token: ")?
    } else {
        let username = match options.username {
            Some(name) => name,
            None => ask("Username: ")?,
        };
        let password = secret("Password: ")?;
        sign_in(&server, &username, &password).await?
    };
    // What this device knew of the account's vault survives a new sign-in to the same server.
    let previous = store
        .load()
        .ok()
        .flatten()
        .filter(|old| old.server == server.base());
    let mut profile = Profile {
        server: server.base().to_owned(),
        token: token.to_string(),
        keys: None,
        kid: previous.as_ref().and_then(|old| old.kid.clone()),
        epoch: previous.as_ref().map_or(0, |old| old.epoch),
    };
    unlock_vault(store, &server, &mut profile, options.recovery, options.off).await?;
    say("");
    say("Signed in. Add this MCP server to your AI client:");
    say(&config(name));
    Ok(())
}

/// Signs in with a password over OPAQUE (rsauth ADR-011) and returns the session token. The
/// password never leaves this device: the server gets a blinded request and then a proof, and
/// the export key the client derives is dropped (and zeroed) here, never sent or kept. When the
/// account's record is still under the server's previous setup, the finish carries a rekey grant
/// and the same password is registered again under the current one right away ([`rekey`]).
pub async fn sign_in(
    server: &Server,
    username: &str,
    password: &str,
) -> BridgeResult<Zeroizing<String>> {
    let (login, request) = Opaque::start(password).map_err(client)?;
    let body = json!({ "username": username, "credentialRequest": encode(&request) });
    let started = server
        .send(
            Method::POST,
            "api/auth/opaque/login/start",
            None,
            Some(&body),
        )
        .await?;
    if !started.ok() {
        return Err(started.error());
    }
    let data = &started.body["data"];
    let (Some(token), Some(response)) = (
        data["login"].as_str(),
        data["credentialResponse"].as_str().and_then(decode),
    ) else {
        return Err(BridgeError::Refused(
            "the sign-in answer is not an OPAQUE credential response".into(),
        ));
    };
    let finalization = login
        .finish(password, &response)
        .map_err(client)?
        .finalization;
    let body = json!({ "login": token, "credentialFinalization": encode(&finalization) });
    let answer = server
        .send(
            Method::POST,
            "api/auth/opaque/login/finish",
            None,
            Some(&body),
        )
        .await?;
    if answer.status == 202 {
        return Err(BridgeError::Usage(
            "This account needs a second sign-in step, which taskies-mcp does not offer. Sign in with --token instead.".into(),
        ));
    }
    if !answer.ok() {
        return Err(match answer.error() {
            BridgeError::Expired => wrong(),
            other => other,
        });
    }
    let token = answer.body["data"]["token"]
        .as_str()
        .map(|token| Zeroizing::new(token.to_owned()))
        .ok_or_else(|| BridgeError::Internal("the sign-in answer has no token".into()))?;
    if let Some(grant) = answer.body["data"]["rekey"].as_str() {
        // The sign-in stands either way: a failed move is tried again at the next sign-in.
        if let Err(error) = rekey(server, &token, grant, password).await {
            tracing::warn!(error = %error, "mcp.opaque.rekey-failed");
        }
    }
    Ok(token)
}

/// Moves the account's password record to the server's current OPAQUE setup after a sign-in
/// under the previous one (rsauth ADR-017): registers the same password again with the sign-in's
/// session and its rekey `grant`, in two round trips. The new export key is dropped (and zeroed):
/// this client keeps no vault password slot.
pub async fn rekey(server: &Server, token: &str, grant: &str, password: &str) -> BridgeResult<()> {
    let (registration, request) = Registration::start(password).map_err(client)?;
    let body = json!({ "rekey": grant, "registrationRequest": encode(&request) });
    let started = server
        .send(
            Method::POST,
            "api/auth/opaque/rekey/start",
            Some(token),
            Some(&body),
        )
        .await?;
    if !started.ok() {
        return Err(started.error());
    }
    let data = &started.body["data"];
    let (Some(state), Some(response)) = (
        data["registration"].as_str(),
        data["registrationResponse"].as_str().and_then(decode),
    ) else {
        return Err(BridgeError::Refused(
            "the rekey answer is not an OPAQUE registration response".into(),
        ));
    };
    let upload = registration
        .finish(password, &response)
        .map_err(client)?
        .upload;
    let body = json!({ "registration": state, "registrationRecord": encode(&upload) });
    let finished = server
        .send(
            Method::POST,
            "api/auth/opaque/rekey/finish",
            Some(token),
            Some(&body),
        )
        .await?;
    if !finished.ok() {
        return Err(finished.error());
    }
    Ok(())
}

fn wrong() -> BridgeError {
    BridgeError::Usage("Wrong username or password.".into())
}

/// A failed OPAQUE client step: a wrong password, or a server answer that cannot be used.
fn client(error: ClientError) -> BridgeError {
    match error {
        ClientError::Rejected => wrong(),
        ClientError::Malformed => {
            BridgeError::Refused("the server's OPAQUE message is malformed".into())
        }
        _ => BridgeError::Internal("the OPAQUE client failed".into()),
    }
}

/// Unlocks again with the saved session (after `lock`, or when the vault's key changed).
pub async fn unlock(store: &Store, recovery: bool, off: bool) -> BridgeResult<()> {
    let mut profile = store.load()?.ok_or(BridgeError::SignedOut)?;
    let server = Server::new(&profile.server)?;
    profile.keys = None;
    unlock_vault(store, &server, &mut profile, recovery, off).await
}

async fn unlock_vault(
    store: &Store,
    server: &Server,
    profile: &mut Profile,
    recovery: bool,
    off: bool,
) -> BridgeResult<()> {
    let answer = server
        .send(Method::GET, "api/auth/vault", Some(&profile.token), None)
        .await?;
    if answer.status == 404 {
        if profile.encrypted() {
            // Only a device that holds the key can turn encryption off, so a server that
            // simply reports no vault is not believed without the person's confirmation.
            if !off {
                return Err(BridgeError::Usage(
                    "The server reports no end-to-end encryption for an account this device knew as encrypted. If you turned encryption off in the Taskies app, run this again with --encryption-off. For another account on the same server, use --profile NAME.".into(),
                ));
            }
            if ask("Type OFF to send tool calls for this account to the server in the clear: ")?
                != "OFF"
            {
                return Err(BridgeError::Usage("Not confirmed; nothing changed.".into()));
            }
            // The epoch stays: the account's next vault starts above it.
            profile.kid = None;
        }
        store.save(profile)?;
        say(
            "This account has no end-to-end encryption: the tools run here on its records, synced in the clear.",
        );
        return Ok(());
    }
    if !answer.ok() {
        return Err(answer.error());
    }
    let header: Header =
        serde_json::from_value(answer.body["data"].clone()).map_err(|_| BridgeError::Tampered)?;
    // Epochs rise for the life of the account, across vaults of new keys (rsauth's
    // `GET /auth/vault/next`), so an older one is a rollback whatever its key.
    if header.epoch < profile.epoch {
        return Err(BridgeError::Usage(
            "The server sent an older copy of this account's key vault than this device saw, so nothing was read or written. For another account on the same server, use --profile NAME.".into(),
        ));
    }
    if profile.encrypted() && profile.kid.as_deref() != Some(header.kid.as_str()) {
        say("Note: this account's vault has a different key than the one this device knew.");
    }
    let typed = if recovery {
        secret("Recovery key: ")?
    } else {
        secret("Encryption passphrase: ")?
    };
    let unlock = if recovery {
        Unlock::Recovery(&typed)
    } else {
        Unlock::Passphrase(&typed)
    };
    let (keys, slot) = vault::open(&header, &unlock, profile.epoch)?;
    profile.keys = Some(keys.export().to_string());
    profile.kid = Some(header.kid.clone());
    profile.epoch = header.epoch.max(profile.epoch);
    store.save(profile)?;
    // Lets the settings page show which slots are in use; failure changes nothing.
    let used = format!("api/auth/vault/slots/{slot}/used");
    let _ = server
        .send(Method::POST, &used, Some(&profile.token), None)
        .await;
    say("Unlocked. The data key is kept in this device's secret store until `taskies-mcp lock`.");
    Ok(())
}

/// Forgets the data key, keeps the session.
pub fn lock(store: &Store) -> BridgeResult<()> {
    let Some(mut profile) = store.load()? else {
        say("Not signed in.");
        return Ok(());
    };
    profile.keys = None;
    store.save(&profile)?;
    say("Locked. Run `taskies-mcp unlock` to unlock again.");
    Ok(())
}

/// Ends the session on the server and forgets everything.
pub async fn logout(store: &Store) -> BridgeResult<()> {
    if let Some(profile) = store.load()?
        && let Ok(server) = Server::new(&profile.server)
    {
        let _ = server
            .send(Method::POST, "api/auth/logout", Some(&profile.token), None)
            .await;
    }
    store.remove()?;
    say("Signed out.");
    Ok(())
}

pub async fn status(store: &Store) -> BridgeResult<()> {
    let Some(profile) = store.load()? else {
        say("Not signed in. Run `taskies-mcp login --server https://tasks.example.com`.");
        return Ok(());
    };
    say(&format!("Server: {}", profile.server));
    let server = Server::new(&profile.server)?;
    let answer = server
        .send(Method::GET, "api/auth/vault", Some(&profile.token), None)
        .await?;
    let state = match (answer.status, profile.keys.is_some()) {
        (401, _) => "session expired: run `taskies-mcp login`",
        (404, false) if !profile.encrypted() => {
            "no end-to-end encryption: the tools run here on records synced in the clear"
        }
        (404, _) => "the server reports no vault: see `taskies-mcp unlock --encryption-off`",
        (200, true) => "end-to-end encrypted, unlocked on this device",
        (200, false) => "end-to-end encrypted, locked: run `taskies-mcp unlock`",
        _ => return Err(answer.error()),
    };
    say(&format!("Account: {state}"));
    Ok(())
}

/// The client configuration for this binary.
pub fn config(name: &str) -> String {
    let command = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|_| "taskies-mcp".into());
    let args = if name == "default" {
        json!(["serve"])
    } else {
        json!(["--profile", name, "serve"])
    };
    json!({ "mcpServers": { "taskies": { "command": command, "args": args } } }).to_string()
}
