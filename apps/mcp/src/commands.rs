//! The terminal commands: sign in and unlock, lock, sign out, status. They ask for secrets on
//! the terminal without echo and never print them.

use std::io::{BufRead, Write};

use hyper::Method;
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
        let body = json!({ "username": username, "password": password.as_str() });
        let answer = server
            .send(Method::POST, "api/auth/login", None, Some(&body))
            .await?;
        if !answer.ok() {
            return Err(match answer.error() {
                BridgeError::Expired => BridgeError::Usage("Wrong username or password.".into()),
                other => other,
            });
        }
        Zeroizing::new(
            answer.body["data"]["token"]
                .as_str()
                .ok_or_else(|| BridgeError::Internal("the sign-in answer has no token".into()))?
                .to_owned(),
        )
    };
    let previous = store.load().ok().flatten();
    let mut profile = Profile {
        server: server.base().to_owned(),
        token: token.to_string(),
        keys: None,
        // The highest epoch seen survives a new sign-in to the same server.
        epoch: previous
            .filter(|old| old.server == server.base())
            .map_or(0, |old| old.epoch),
    };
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
    profile.keys = None;
    unlock_vault(store, &server, &mut profile, recovery).await
}

async fn unlock_vault(
    store: &Store,
    server: &Server,
    profile: &mut Profile,
    recovery: bool,
) -> BridgeResult<()> {
    let answer = server
        .send(Method::GET, "api/auth/vault", Some(&profile.token), None)
        .await?;
    if answer.status == 404 {
        store.save(profile)?;
        say(
            "This account has no end-to-end encryption: tool calls go to the server's MCP endpoint.",
        );
        return Ok(());
    }
    if !answer.ok() {
        return Err(answer.error());
    }
    let header: Header =
        serde_json::from_value(answer.body["data"].clone()).map_err(|_| BridgeError::Tampered)?;
    if header.epoch < profile.epoch {
        return Err(BridgeError::Tampered);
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
    let (keys, slot) = vault::open(&header, &unlock)?;
    profile.keys = Some(keys.export().to_string());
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
        (404, false) => "no end-to-end encryption: tool calls go to the server",
        (404, true) => "the server reports no vault: run `taskies-mcp login` to confirm",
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
