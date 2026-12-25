//! The terminal commands: sign in and unlock, lock, sign out, status. They ask for secrets on
//! the terminal without echo and never print them.

use std::io::{BufRead, Write};

use rsauth::vault::Standing;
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
    /// Accept a server that reports no vault for an account this device knew as encrypted.
    pub off: bool,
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
        epoch: previous.as_ref().map_or(0, |old| old.epoch),
        sharing: previous.as_ref().and_then(|old| old.sharing.clone()),
    };
    unlock_vault(store, &server, &mut profile, options.recovery, options.off).await?;
    say("");
    say("Signed in. Add this MCP server to your AI client:");
    say(&config(name));
    Ok(())
}

/// Unlocks again with the saved session (after `lock`, or when the vault's key changed).
pub async fn unlock(store: &Store, recovery: bool, off: bool) -> BridgeResult<()> {
    let mut profile = store.load()?.ok_or(BridgeError::SignedOut)?;
    let server = Server::new(&profile.server)?;
    unlock_vault(store, &server, &mut profile, recovery, off).await
}

async fn unlock_vault(
    store: &Store,
    server: &Server,
    profile: &mut Profile,
    recovery: bool,
    off: bool,
) -> BridgeResult<()> {
    let header = sync::vault(server, &profile.token).await?;
    // Damaged keys count as none, so unlocking again repairs them.
    let held = profile.held().ok().flatten();
    let standing = sync::standing(
        server,
        &profile.token,
        held.as_ref(),
        profile.epoch,
        header.as_ref(),
    )
    .await;
    let Some(header) = header else {
        // Only a device that held the key can check that a person turned encryption off, so a
        // server that simply reports no vault is not believed without confirmation.
        if !matches!(standing, Ok(Standing::Off)) {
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
            profile.keys = None;
            profile.epoch = 0;
            profile.sharing = None;
        }
        store.save(profile)?;
        say(
            "This account has no end-to-end encryption: the tools run here on its records, synced in the clear.",
        );
        return Ok(());
    };
    match standing {
        // Epochs rise for the life of the account, across vaults of new keys, so an older one
        // is a rollback whatever its key.
        Err(BridgeError::Tampered) => {
            return Err(BridgeError::Usage(
                "The server sent an older or changed copy of this account's key vault, so nothing was read or written. For another account on the same server, use --profile NAME.".into(),
            ));
        }
        Err(BridgeError::KeyChanged) => say(
            "Note: this account's vault has a different key than the one this device knew, and the server cannot prove that you replaced it.",
        ),
        Err(error) => return Err(error),
        Ok(_) => {}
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
    profile.epoch = header.epoch.max(profile.epoch);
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
    let state = match state(&server, &profile).await {
        Err(BridgeError::Expired) => "session expired: run `taskies-mcp login`",
        Err(BridgeError::KeyChanged) => {
            "the encryption key changed or is gone, and the server cannot prove why: see `taskies-mcp unlock --encryption-off`"
        }
        Ok(Standing::Off) => {
            "no end-to-end encryption: the tools run here on records synced in the clear"
        }
        Ok(Standing::Ended) => {
            "encryption was turned off, confirm it: see `taskies-mcp unlock --encryption-off`"
        }
        Ok(Standing::Unlocked) => "end-to-end encrypted, unlocked on this device",
        Ok(Standing::Locked) => "end-to-end encrypted, locked: run `taskies-mcp unlock`",
        Err(error) => return Err(error),
    };
    say(&format!("Account: {state}"));
    Ok(())
}

async fn state(server: &Server, profile: &Profile) -> BridgeResult<Standing> {
    let header = sync::vault(server, &profile.token).await?;
    sync::standing(
        server,
        &profile.token,
        profile.held()?.as_ref(),
        profile.epoch,
        header.as_ref(),
    )
    .await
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
