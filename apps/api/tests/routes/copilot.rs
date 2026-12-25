//! The Copilot plugin (`apps/copilot`, `docs/copilot.md`) against the real routes over a socket,
//! with the device's storage in memory.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Mutex;

use axum::Router;
use rsauth::vault::{DataKey, Keys, Kid, RecoveryKey, new_id};
use serde_json::{Value, json};
use taskies_client::{Api, BridgeError, BridgeResult, signin};
use taskies_copilot::{Device, Session, session::origin};
use taskies_mcp::client::Server;
use taskies_tools::rpc::{Call, Outcome};

use crate::helpers::testing::{PASSWORD, call, lock_out, opaque_app, opaque_sign_up, reach};

type Entries = Mutex<HashMap<String, String>>;

fn get(entries: &Entries, key: &str) -> Option<String> {
    entries.lock().expect("entries").get(key).cloned()
}

fn set(entries: &Entries, key: &str, value: Option<&str>) {
    let mut entries = entries.lock().expect("entries");
    match value {
        Some(value) => entries.insert(key.to_owned(), value.to_owned()),
        None => entries.remove(key),
    };
}

/// What Copilot keeps for the plugin.
#[derive(Default)]
struct Memory {
    secrets: Entries,
    stored: Entries,
}

impl Device for Memory {
    async fn secret(&self, key: &str) -> BridgeResult<Option<String>> {
        Ok(get(&self.secrets, key))
    }

    async fn keep(&self, key: &str, value: Option<&str>) -> BridgeResult<()> {
        set(&self.secrets, key, value);
        Ok(())
    }

    async fn read(&self, key: &str) -> BridgeResult<Option<String>> {
        Ok(get(&self.stored, key))
    }

    async fn write(&self, key: &str, value: &str) -> BridgeResult<()> {
        set(&self.stored, key, Some(value));
        Ok(())
    }
}

/// The plugin on one device, and the server it talks to.
struct Plugin {
    app: Router,
    server: Server,
    address: String,
    device: Memory,
    session: Session,
}

impl Plugin {
    async fn new() -> Self {
        let app = opaque_app().await;
        opaque_sign_up(&app, "alice", PASSWORD).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("listener");
        let address = listener.local_addr().expect("address");
        let served = app
            .clone()
            .into_make_service_with_connect_info::<SocketAddr>();
        tokio::spawn(async move { axum::serve(listener, served).await });
        Self {
            app,
            server: reach(address),
            address: format!("http://{address}"),
            device: Memory::default(),
            session: Session::default(),
        }
    }

    fn enter(&self, name: &str, value: &str) {
        set(&self.device.secrets, name, Some(value));
    }

    fn entered(&self, name: &str) -> bool {
        get(&self.device.secrets, name).is_some()
    }

    async fn tool(&mut self, name: &str, arguments: Value) -> BridgeResult<String> {
        let call = Call {
            id: Value::Null,
            name: name.to_owned(),
            arguments,
            resource: None,
        };
        let outcome = self
            .session
            .call(&self.device, &self.server, &self.address, &call)
            .await?;
        let Outcome::Done(output) = outcome else {
            panic!("{outcome:?}");
        };
        Ok(output.text)
    }

    async fn today(&mut self) -> BridgeResult<String> {
        self.tool("search_tasks", json!({ "text": "milk" })).await
    }

    /// A session of the web app.
    async fn web(&self) -> String {
        signin::password(&self.server, "alice", PASSWORD, None, "Browser")
            .await
            .expect("signed in")
            .session
            .token
            .to_string()
    }

    async fn get(&self, path: &str, token: &str) -> Value {
        call(&self.app, "GET", path, Some(token), None).await.body
    }
}

/// Gives the account a vault with a recovery key.
async fn encrypt(plugin: &Plugin, token: &str) -> String {
    let mut random = |bytes: &mut [u8]| plugin.server.fill(bytes);
    let keys = Keys::new(DataKey::new([9; 32]), Kid::new([7; 16]));
    let recovery = RecoveryKey::generate(&mut random);
    let id = new_id(&mut random);
    let slot = keys
        .recovery(&mut random, &id, "Recovery key", &recovery)
        .expect("slot");
    let vault = json!(keys.create(vec![slot], 1).expect("vault"));
    let answer = call(
        &plugin.app,
        "POST",
        "/api/auth/vault",
        Some(token),
        Some(vault),
    )
    .await;
    assert_eq!(answer.status, 201, "{}", answer.body);
    recovery.format().to_string()
}

#[tokio::test]
async fn uses_the_password_once_and_stops_when_the_session_ends() {
    let mut plugin = Plugin::new().await;
    assert!(matches!(plugin.today().await, Err(BridgeError::SignedOut)));

    plugin.enter("username", "alice");
    plugin.enter("password", "not the password at all");
    assert!(matches!(plugin.today().await, Err(BridgeError::Usage(_))));
    assert!(
        !plugin.entered("password"),
        "a wrong one is not tried again"
    );

    plugin.enter("password", PASSWORD);
    plugin
        .tool("add_project", json!({ "name": "Groceries" }))
        .await
        .expect("project");
    plugin
        .tool("add_task", json!({ "text": "Buy oat milk #Groceries" }))
        .await
        .expect("added");
    assert!(!plugin.entered("password"));
    // Copilot was closed and opened again.
    plugin.session = Session::default();
    assert!(
        plugin
            .today()
            .await
            .expect("found")
            .contains("Buy oat milk")
    );

    let web = plugin.web().await;
    let sessions = plugin.get("/api/auth/sessions", &web).await;
    let own = sessions["items"]
        .as_array()
        .expect("sessions")
        .iter()
        .find(|session| {
            let agent = session["userAgent"].as_str().unwrap_or_default();
            agent.starts_with("Taskies in Copilot/")
        })
        .expect("the plugin's own session")
        .clone();
    let path = format!("/api/auth/sessions/{}", own["id"].as_str().expect("id"));
    let ended = call(&plugin.app, "DELETE", &path, Some(&web), None).await;
    assert!(ended.status.is_success(), "{}", ended.body);
    assert!(matches!(plugin.today().await, Err(BridgeError::Expired)));
    assert!(!plugin.entered("session"));
    assert!(matches!(plugin.today().await, Err(BridgeError::SignedOut)));
}

#[tokio::test]
async fn opens_and_seals_an_encrypted_account() {
    let mut plugin = Plugin::new().await;
    let web = plugin.web().await;
    let recovery = encrypt(&plugin, &web).await;
    plugin.enter("username", "alice");
    plugin.enter("password", PASSWORD);
    assert!(matches!(plugin.today().await, Err(BridgeError::Locked)));

    plugin.enter("passphrase", "not the passphrase");
    assert!(plugin.today().await.is_err());
    assert!(!plugin.entered("passphrase"));

    plugin.enter("passphrase", &recovery);
    plugin
        .tool("add_project", json!({ "name": "Groceries" }))
        .await
        .expect("project");
    plugin
        .tool("add_task", json!({ "text": "Buy oat milk #Groceries" }))
        .await
        .expect("added");
    assert!(!plugin.entered("passphrase"));
    plugin.session = Session::default();
    assert!(
        plugin
            .today()
            .await
            .expect("found")
            .contains("Buy oat milk")
    );

    let pulled = call(
        &plugin.app,
        "POST",
        "/api/v1/sync",
        Some(&web),
        Some(json!({})),
    )
    .await;
    let records = pulled.body["pull"].as_array().expect("pull");
    assert!(!records.is_empty());
    assert!(
        records
            .iter()
            .all(|record| record["data"]["sealed"].is_string())
    );
}

/// The same API, except that it reports no vault.
async fn hiding_the_vault(app: &Router) -> Server {
    let app = Router::new()
        .route(
            "/api/auth/vault",
            axum::routing::get(|| async { axum::http::StatusCode::NOT_FOUND }),
        )
        .fallback_service(app.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let address = listener.local_addr().expect("address");
    let served = app.into_make_service_with_connect_info::<SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, served).await });
    reach(address)
}

/// A browser forgets the secrets when it closes, but not that the account was encrypted.
#[tokio::test]
async fn never_takes_an_encrypted_account_for_a_plain_one() {
    let mut plugin = Plugin::new().await;
    let web = plugin.web().await;
    let recovery = encrypt(&plugin, &web).await;
    plugin.enter("username", "alice");
    plugin.enter("password", PASSWORD);
    plugin.enter("passphrase", &recovery);
    plugin.today().await.expect("unlocked");

    // The same address for the plugin, so what it saw there still counts.
    plugin.server = hiding_the_vault(&plugin.app).await;
    plugin.session = Session::default();
    for forgets in [false, true] {
        if forgets {
            plugin.device.secrets.lock().expect("entries").clear();
            plugin.enter("username", "alice");
            plugin.enter("password", PASSWORD);
        }
        let refused = plugin
            .tool("add_task", json!({ "text": "In the clear" }))
            .await;
        assert!(
            matches!(refused, Err(BridgeError::KeyChanged | BridgeError::Locked)),
            "{refused:?}"
        );
    }
}

#[tokio::test]
async fn a_known_browser_stays_in_while_strangers_guess() {
    let mut plugin = Plugin::new().await;
    for guessed in [false, true] {
        if guessed {
            lock_out(&plugin.app, "alice").await;
            // The browser closed, and the user writes the name in another way.
            plugin.device.secrets.lock().expect("entries").clear();
            plugin.session = Session::default();
        }
        plugin.enter("username", if guessed { "Alice" } else { "alice" });
        plugin.enter("password", PASSWORD);
        plugin.today().await.expect("signed in");
    }
}

/// The first sign-in on a device knows only from the user that the account is encrypted.
#[tokio::test]
async fn believes_the_user_who_enters_a_passphrase() {
    let mut plugin = Plugin::new().await;
    plugin.server = hiding_the_vault(&plugin.app).await;
    plugin.enter("username", "alice");
    plugin.enter("password", PASSWORD);
    plugin.enter("passphrase", "a long enough passphrase");
    let write = json!({ "text": "In the clear" });
    let refused = plugin.tool("add_task", write.clone()).await;
    assert!(matches!(refused, Err(BridgeError::Usage(_))), "{refused:?}");
    let again = plugin.tool("add_task", write).await;
    assert!(matches!(again, Err(BridgeError::SignedOut)), "{again:?}");
}

/// The sign-in is made for the origin of the address the user typed, written as the server has it.
#[test]
fn an_address_has_one_origin() {
    for (address, expected) in [
        ("https://Tasks.Example.com", "https://tasks.example.com"),
        (
            "https://tasks.example.com:443/taskies",
            "https://tasks.example.com",
        ),
        ("http://localhost:3000", "http://localhost:3000"),
        ("http://[::1]:80", "http://[::1]"),
    ] {
        assert_eq!(origin(address), expected);
    }
}
