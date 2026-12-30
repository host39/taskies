//! The Copilot plugin (`apps/copilot`, `docs/copilot.md`) against the real routes over a socket,
//! with the device's storage in memory.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::Router;
use rsauth::ports::{MfaCipher, MfaCrypto};
use rsauth::testing::Fakes;
use rsauth::vault::{DataKey, Keys, Kid, RecoveryKey, new_id};
use rsauth::{Mail, Purpose, code_for_server};
use serde_json::{Value, json};
use taskies_client::{Api, BridgeError, BridgeResult, Profile, signin};
use taskies_copilot::{Device, Session, session::origin};
use taskies_mcp::client::Server;
use taskies_tools::rpc::{Call, Outcome};

use crate::helpers::testing::{
    PASSWORD, PUBLIC_URL, call, email_captcha, is_sealed_record, lock_out, mfa_app, opaque_app,
    opaque_proof, opaque_sign_up, reach,
};

const EMAIL: &str = "alice@example.com";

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
        Self::on(app).await
    }

    async fn on(app: Router) -> Self {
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

    fn profile(&self) -> Profile {
        let saved = get(&self.device.secrets, "session").expect("saved session");
        serde_json::from_str(&saved).expect("profile")
    }

    async fn assert_second_step(&self, first: &str, second: &str) {
        let sessions = self.get("/api/auth/sessions", &self.profile().token).await;
        let current = sessions["items"]
            .as_array()
            .expect("sessions")
            .iter()
            .find(|session| session["current"] == true)
            .expect("current session");
        assert_eq!(current["methods"], json!([first, second]));
        assert_eq!(current["assurance"], "aal2");
        assert!(!self.entered("password"));
        assert!(!self.entered("email-code"));
        assert!(!self.entered("second-factor"));
    }

    /// Ask through the plugin, then enter only the newly delivered sign-in code in settings.
    async fn request_code(&mut self, fakes: &Fakes) {
        let sent = fakes.mailer.sent().len();
        self.enter("username", EMAIL);
        let proof = email_captcha(&self.app).await;
        self.enter("captcha-response", &proof);
        self.enter("email-code", "SEND");
        let requested = self.today().await;
        assert!(
            matches!(&requested, Err(BridgeError::Usage(message)) if message.starts_with("Check your email.")),
            "{requested:?}"
        );
        assert!(!self.entered("email-code"));
        assert!(!self.entered("captcha-response"));
        assert!(!self.entered("session"));
        let mail = new_mail(fakes, sent, Purpose::SignIn).await;
        self.enter("email-code", mail.code());
    }
}

async fn new_mail(fakes: &Fakes, sent: usize, purpose: Purpose) -> Mail {
    for _ in 0..200 {
        let mail = fakes
            .mailer
            .sent()
            .into_iter()
            .skip(sent)
            .find(|mail| mail.to() == EMAIL && mail.purpose() == purpose);
        if let Some(mail) = mail {
            return mail;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no new {purpose:?} mail");
}

/// Confirm the current address in this session before adding its first authenticator.
async fn confirm_email(app: &Router, fakes: &Fakes, token: &str) {
    let sent = fakes.mailer.sent().len();
    let path = "/api/auth/email/change";
    let body = json!({ "email": EMAIL });
    let start = call(app, "POST", path, Some(token), Some(body)).await;
    assert_eq!(start.status, 202);
    let mail = new_mail(fakes, sent, Purpose::Change).await;
    let code = code_for_server(PUBLIC_URL, mail.code())
        .expect("valid server origin")
        .expect("server-bound code");
    let path = "/api/auth/email/confirm";
    let body = json!({ "code": code });
    let confirmed = call(app, "POST", path, Some(token), Some(body)).await;
    assert_eq!(confirmed.status, 200);
}

/// RFC 6238 Appendix B gives two consecutive time steps. Supply its public SHA-1 test seed
/// for the first enrollment. RSAuth handles every operation and draws all recovery codes.
#[derive(Default)]
struct TestAuthenticator {
    enrolled: AtomicBool,
}

impl MfaCrypto for TestAuthenticator {
    fn random(&self) -> [u8; 32] {
        if self.enrolled.swap(true, Ordering::Relaxed) {
            MfaCipher.random()
        } else {
            *b"12345678901234567890123456789012"
        }
    }

    fn seal(&self, key: &[u8; 32], plaintext: &[u8], aad: &[u8]) -> Vec<u8> {
        MfaCipher.seal(key, plaintext, aad)
    }

    fn open(&self, key: &[u8; 32], sealed: &[u8], aad: &[u8]) -> Option<Vec<u8>> {
        MfaCipher.open(key, sealed, aad)
    }

    fn hmac_sha1(&self, key: &[u8], message: &[u8]) -> [u8; 20] {
        MfaCipher.hmac_sha1(key, message)
    }

    fn hmac_sha256(&self, key: &[u8], message: &[u8]) -> [u8; 32] {
        MfaCipher.hmac_sha256(key, message)
    }
}

async fn with_authenticator() -> (Plugin, Fakes) {
    let (app, fakes) = mfa_app(TestAuthenticator::default()).await;
    // RFC 6238, T = 1111111109, six digits as used by RSAuth.
    fakes
        .clock
        .set("2005-03-18T01:58:29Z".parse().expect("time"));
    (Plugin::on(app).await, fakes)
}

const NEXT_CODE: &str = "050471";

async fn enroll(plugin: &Plugin, fakes: &Fakes, token: &str) {
    let begin = "/api/auth/mfa/totp/begin";
    let started = call(&plugin.app, "POST", begin, Some(token), Some(json!({}))).await;
    assert_eq!(started.status, 200);
    let confirm = "/api/auth/mfa/totp/confirm";
    let code = json!({ "code": "081804" });
    let confirmed = call(&plugin.app, "POST", confirm, Some(token), Some(code)).await;
    assert_eq!(confirmed.status, 204);
    // T = 1111111111, the next time step.
    fakes
        .clock
        .set("2005-03-18T01:58:31Z".parse().expect("time"));
}

/// Each case uses the default three mails per hour for sign-in, confirmation and a new sign-in.
async fn enrolled_email() -> (Plugin, Fakes, Profile) {
    let (mut plugin, fakes) = with_authenticator().await;
    plugin.request_code(&fakes).await;
    plugin
        .tool("add_project", json!({ "name": "Groceries" }))
        .await
        .expect("project");
    plugin
        .tool("add_task", json!({ "text": "Buy oat milk #Groceries" }))
        .await
        .expect("added");
    assert!(!plugin.entered("email-code"));
    let profile = plugin.profile();
    confirm_email(&plugin.app, &fakes, &profile.token).await;
    enroll(&plugin, &fakes, &profile.token).await;

    // A new installation knows neither the session nor the vault key.
    plugin.device = Memory::default();
    plugin.session = Session::default();
    (plugin, fakes, profile)
}

#[tokio::test]
async fn email_alone_cannot_open_an_enrolled_account() {
    let (mut plugin, fakes, _) = enrolled_email().await;
    plugin.request_code(&fakes).await;
    assert!(matches!(plugin.today().await, Err(BridgeError::SecondStep)));
    assert!(!plugin.entered("session"));
    assert!(!plugin.entered("email-code"));
}

#[tokio::test]
async fn email_and_an_authenticator_or_recovery_code_open_an_enrolled_account() {
    for factor in ["totp", "recovery_code"] {
        let (mut plugin, fakes, profile) = enrolled_email().await;
        let second = if factor == "totp" {
            NEXT_CODE.to_owned()
        } else {
            let path = "/api/auth/mfa/recovery-codes";
            let body = json!({ "code": NEXT_CODE });
            let reply = call(&plugin.app, "POST", path, Some(&profile.token), Some(body)).await;
            assert_eq!(reply.status, 200);
            reply.body["data"]["codes"][0]
                .as_str()
                .expect("recovery code")
                .to_owned()
        };

        plugin.request_code(&fakes).await;
        plugin.enter("second-factor", &second);
        assert!(
            plugin
                .today()
                .await
                .expect("found")
                .contains("Buy oat milk")
        );
        plugin.assert_second_step("email", factor).await;
    }
}

#[tokio::test]
async fn password_and_authenticator_open_a_copilot_session() {
    let (mut plugin, fakes) = with_authenticator().await;
    let token = opaque_sign_up(&plugin.app, "alice", PASSWORD).await;
    let path = "/api/auth/opaque/confirm";
    let proof = opaque_proof(&plugin.app, "alice", PASSWORD).await;
    let confirmed = call(&plugin.app, "POST", path, Some(&token), Some(proof)).await;
    assert_eq!(confirmed.status, 204);
    enroll(&plugin, &fakes, &token).await;
    plugin.enter("username", "alice");
    plugin.enter("password", PASSWORD);
    plugin.enter("second-factor", NEXT_CODE);
    plugin.today().await.expect("signed in");
    plugin.assert_second_step("password", "totp").await;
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
    let identity = crate::helpers::testing::vault_identity(&plugin.app, token, &mut random).await;
    let vault = json!(
        keys.create(&mut random, &identity, vec![slot], None, 1)
            .expect("vault")
    );
    let answer = call(
        &plugin.app,
        "POST",
        "/api/auth/vault",
        Some(token),
        Some(vault),
    )
    .await;
    assert_eq!(answer.status, 201, "{}", answer.body);
    recovery.format().as_str().to_owned()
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
            .all(|record| is_sealed_record(&record["data"]))
    );
}

/// The same API, except that it reports no vault.
async fn hiding_the_vault(app: &Router) -> Server {
    let app = Router::new()
        .route(
            "/api/auth/vault",
            axum::routing::get(|| async {
                (
                    axum::http::StatusCode::NOT_FOUND,
                    axum::Json(json!({"error":{"code":"VAULT_MISSING"}})),
                )
            }),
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
