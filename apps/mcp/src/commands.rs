//! The terminal commands: sign in and unlock, lock, sign out, status. They ask for secrets on
//! the terminal without echo and never print them.

use std::fmt;
use std::io::{BufRead, Write};

use serde_json::json;
use taskies_client::vault::{self, Unlock};
use taskies_client::{BridgeError, BridgeResult, Profile, signin, sync};
use zeroize::Zeroizing;

use crate::client::{AGENT, Server};
use crate::profile::Store;

/// Options of `login`.
pub struct Login {
    pub server: String,
    pub username: Option<String>,
    /// Paste a session token instead of a password (accounts that sign in with OpenID Connect
    /// or email).
    pub token: bool,
    pub recovery: bool,
}

impl fmt::Debug for Login {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Login")
            .field("token_mode", &self.token)
            .field("recovery", &self.recovery)
            .finish_non_exhaustive()
    }
}

/// An error with what to do about it in a terminal.
pub fn advice(error: &BridgeError) -> String {
    match error {
        BridgeError::SignedOut
        | BridgeError::Expired
        | BridgeError::Locked
        | BridgeError::KeyChanged => {
            format!("{error} Run `taskies-mcp login` in a terminal.")
        }
        _ => error.to_string(),
    }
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
        let username = username.trim();
        let device = store.device(server.base(), username);
        let signed = signin::moving(&server, username, &password, device.as_deref(), AGENT).await;
        let signed = match signed {
            Err(BridgeError::SecondStep) => {
                return Err(BridgeError::Usage(
                    "This account needs a second sign-in step, which taskies-mcp login does not offer. Sign in with --token instead.".into(),
                ));
            }
            other => other?,
        };
        if let Some(device) = signed.device {
            store.keep_device(server.base(), username, device)?;
        }
        signed.session.token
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
        keys: previous.as_ref().and_then(|old| old.keys.clone()),
        memory: previous
            .as_ref()
            .map(|old| old.memory.clone())
            .unwrap_or_default(),
        sharing: previous.as_ref().and_then(|old| old.sharing.clone()),
    };
    if profile.keys.is_none() {
        sync::setup(&server, &profile.token, &profile.memory).await?;
    }
    unlock_vault(store, &server, &mut profile, options.recovery).await?;
    say("");
    say("Signed in. Add this MCP server to your AI client:");
    say(&config(name));
    Ok(())
}

/// Unlocks again with the saved session (after `lock`, or when the vault's key changed).
pub async fn unlock(store: &Store, recovery: bool) -> BridgeResult<()> {
    let mut profile = store.load()?.ok_or(BridgeError::SignedOut)?;
    let server = Server::new(&profile.server)?;
    unlock_vault(store, &server, &mut profile, recovery).await
}

/// Gets the account's key: from the server while the account lets it, else with what only the
/// person has.
async fn unlock_vault(
    store: &Store,
    server: &Server,
    profile: &mut Profile,
    recovery: bool,
) -> BridgeResult<()> {
    // Damaged keys count as none, so unlocking again repairs them.
    let held = profile.held().ok().flatten();
    match sync::follow(server, &profile.token, held, &profile.memory).await {
        Ok((keys, memory)) => {
            profile.keys = Some(keys.export().to_string());
            profile.memory = memory;
            store.save(profile)?;
            say(
                "Ready. The data key is kept in this device's secret store until `taskies-mcp lock`.",
            );
            return Ok(());
        }
        Err(BridgeError::Locked) => {}
        Err(BridgeError::KeyChanged) => {
            say("Note: this account's vault has a different key than the one this device knew.");
        }
        Err(BridgeError::Tampered) => {
            return Err(BridgeError::Usage(
                "The server sent an older or changed copy of this account's key vault, so nothing was read or written. For another account on the same server, use --profile NAME.".into(),
            ));
        }
        Err(error) => return Err(error),
    }
    let header = sync::vault(server, &profile.token)
        .await?
        .ok_or(BridgeError::KeyChanged)?;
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
    let (keys, slot) = vault::open(&header, &unlock, profile.memory.seen())?;
    let held = Some(keys.clone());
    let (_, memory) = sync::follow(server, &profile.token, held, &profile.memory).await?;
    profile.keys = Some(keys.export().to_string());
    profile.memory = memory;
    store.save(profile)?;
    vault::used(server, &profile.token, &slot).await;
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
        signin::sign_out(&server, &profile.token).await;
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
    let held = profile.held()?;
    let locked = held.is_none();
    let state = match sync::follow(&server, &profile.token, held, &profile.memory).await {
        Ok(_) if locked => "encrypted, and the server can open it",
        Ok(_) => "encrypted, unlocked on this device",
        Err(BridgeError::Locked) => "only your devices can open it: run `taskies-mcp unlock`",
        Err(BridgeError::Expired) => "session expired: run `taskies-mcp login`",
        Err(BridgeError::KeyChanged) => "the encryption key changed: run `taskies-mcp unlock`",
        Err(BridgeError::NotSetUp) => "not set up yet: sign in once in the Taskies app",
        Err(error) => return Err(error),
    };
    say(&format!("Account: {state}"));
    Ok(())
}

/// The client configuration for this binary.
pub fn config(name: &str) -> String {
    let command = std::env::current_exe()
        .map_or_else(|_| "taskies-mcp".into(), |path| path.display().to_string());
    let args = if name == "default" {
        json!(["serve"])
    } else {
        json!(["--profile", name, "serve"])
    };
    json!({ "mcpServers": { "taskies": { "command": command, "args": args } } }).to_string()
}
