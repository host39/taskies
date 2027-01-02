//! Helpers for colocated route tests: the real app on rsauth's in-memory fakes and an in-memory
//! record store, so no test needs Postgres.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use rsauth::base64url::encode;
use rsauth::opaque::{Login, Registration, Server, generate_setup};
use rsauth::ports::{HmacHasher, MfaCrypto};
use rsauth::testing::{FAKE_ISSUER, FakeOpaque, Fakes, solve_captcha};
use rsauth::vault::{
    Caller, GroupPage, Identity, KeyRing, Keys, OsRandom, Random, RecoveryKey, Trust, new_id,
};
use rsauth::{
    AuthConfig, AuthMethod, Changed, ChangesInput, Email, EmailConfig, ForwardConfig, GroupId,
    MfaConfig, NewAccounts, OidcConfig, Principal, RsAuth, SignupConfig, Signups, UserId,
    VaultStatus, WebAuthnConfig,
};
use serde_json::{Value, json};
use taskies_core::Ports;
use taskies_core::ShareRepository;
use taskies_core::testing::sharing::GroupLookup;
use taskies_core::testing::{MemoryBlobs, MemoryRecords};
use taskies_core::{DomainError, DomainResult, Environment, LogLevel};
use taskies_database::{DbConfig, DbSsl};
use taskies_middleware::HttpError;
use tokio::sync::Mutex;
use tower::ServiceExt;
use uuid::Uuid;

use crate::config::{AndroidConfig, AppConfig, AttachmentConfig, BackupConfig, BackupKey};
use crate::helpers::groups::ListWrites;
use crate::helpers::vaults::AuthVaults;
use crate::{AppDependencies, app_with_list_writes, backup_service};

/// A stored record uses either the account envelope or a list envelope.
pub(crate) fn is_sealed_record(data: &Value) -> bool {
    taskies_crypto::parse(data).is_ok() || taskies_crypto::parse_shared(data).is_ok()
}

/// Serves `app` on a local socket and returns its address.
pub(crate) async fn listen(app: &Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let address = listener.local_addr().expect("address");
    let served = app
        .clone()
        .into_make_service_with_connect_info::<SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, served).await });
    address
}

/// The setup token of the first account in tests.
pub(crate) const SETUP: &str = "a-long-enough-setup-token";

/// The address people open the test server at, which sign-ins are made for.
pub(crate) const PUBLIC_URL: &str = "https://tasks.example.com";

/// Where [`signin_app`] mails signup requests.
pub(crate) const ADMIN_MAIL: &str = "admin@example.com";

/// The password of the accounts tests register.
pub(crate) const PASSWORD: &str = "correct horse battery";

const MFA_KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

/// Local config whose database is unreachable (port 1), so readiness reports `down`.
pub(crate) fn config() -> AppConfig {
    AppConfig {
        environment: Environment::Local,
        host: "127.0.0.1".to_owned(),
        port: 3000,
        log_level: LogLevel::Error,
        auto_migrate: false,
        cors_allowed_origins: Vec::new(),
        db: DbConfig {
            host: "127.0.0.1".to_owned(),
            port: 1,
            database: "test".to_owned(),
            username: "postgres".to_owned(),
            password: "postgres".to_owned(),
            ssl: DbSsl::Disabled,
            pool_max: 1,
            connection_timeout: Duration::from_millis(500),
        },
        record_quota: taskies_database::SqlxRecordRepository::DEFAULT_RECORD_QUOTA,
        attachments: AttachmentConfig {
            quota: 64,
            ..AttachmentConfig::default()
        },
        backups: BackupConfig {
            key: Some(BackupKey::new(test_key())),
            ..BackupConfig::default()
        },
        android: AndroidConfig::default(),
        assistant: None,
    }
}

/// A fresh age post-quantum secret key for server backups.
pub(crate) fn test_key() -> String {
    use age::secrecy::ExposeSecret;
    age::pq::Identity::generate()
        .to_string()
        .expose_secret()
        .to_owned()
}

/// rsauth on in-memory fakes, with open registration after the first (setup) account.
pub(crate) async fn auth() -> RsAuth {
    auth_with_registration(Signups::Open, false).await
}

pub(crate) async fn closed_registration_app() -> Router {
    app_on(config(), auth_with_registration(Signups::Off, false).await)
}

pub(crate) async fn read_credentials_app() -> Router {
    app_on(config(), auth_with_registration(Signups::Open, true).await)
}

async fn auth_with_registration(registration: Signups, read_credentials: bool) -> RsAuth {
    let config = AuthConfig::builder()
        .public_url(PUBLIC_URL)
        .setup_token(SETUP)
        .opaque_setup(Fakes::SETUP)
        .registration(registration)
        .read_credentials(read_credentials)
        .build()
        .expect("valid auth config");
    // Group creation verifies the vault proof produced by the real RSAuth client.
    let mut ports = Fakes::new().ports();
    ports.vault.digest = Arc::new(rsauth::ports::ShaDigest);
    RsAuth::builder()
        .ports(ports)
        .config(config)
        .build()
        .await
        .expect("built")
}

/// rsauth on in-memory fakes with every sign-in method Taskies offers: passwords (sign-ups wait for
/// approval), OpenID Connect (the fakes' issuer, named "Authelia"), and email (new accounts open),
/// with password recovery and signup requests mailed to [`ADMIN_MAIL`]. The links open the web
/// app's pages (`/auth/email`, `/auth/recover`, `/auth/signup`). The fakes keep the mail and
/// accept the ID tokens a test registers.
pub(crate) async fn signin_app() -> (Router, Fakes) {
    signin_app_at(FAKE_ISSUER, NewAccounts::Pending).await
}

/// [`signin_app`] whose OpenID Connect provider is at `issuer`, with `new_accounts` for first
/// sign-ins there.
pub(crate) async fn signin_app_at(issuer: &str, new_accounts: NewAccounts) -> (Router, Fakes) {
    signin_app_with(issuer, new_accounts, None, None).await
}

/// The same mail capture as [`signin_app`], with real OPAQUE for password confirmation.
pub(crate) async fn recovery_app() -> (Router, Fakes) {
    signin_app_with(
        FAKE_ISSUER,
        NewAccounts::Pending,
        Some(&generate_setup()),
        None,
    )
    .await
}

/// Like [`recovery_app`], with optional second factors and a test authenticator.
pub(crate) async fn mfa_app(crypto: impl MfaCrypto + 'static) -> (Router, Fakes) {
    signin_app_with(
        FAKE_ISSUER,
        NewAccounts::Pending,
        Some(&generate_setup()),
        Some(Arc::new(crypto)),
    )
    .await
}

async fn signin_app_with(
    issuer: &str,
    new_accounts: NewAccounts,
    setup: Option<&str>,
    crypto: Option<Arc<dyn MfaCrypto>>,
) -> (Router, Fakes) {
    let fakes = Fakes::new();
    let settings = AuthConfig::builder()
        .public_url(PUBLIC_URL)
        .encryption(rsauth::EncryptionConfig::new(Fakes::ENCRYPTION_KEY).expect("test key"))
        .methods(vec![
            AuthMethod::Password,
            AuthMethod::Oidc,
            AuthMethod::Email,
        ])
        .setup_token(SETUP)
        .opaque_setup(setup.unwrap_or(Fakes::SETUP))
        .registration(Signups::Pending)
        .signup(
            SignupConfig::builder("http://localhost:4000/auth/signup")
                .notify(vec![Email::new(ADMIN_MAIL).expect("valid address")])
                .build()
                .expect("valid signup config"),
        )
        .oidc(
            OidcConfig::builder(issuer, "taskies")
                .name("Authelia")
                .new_accounts(new_accounts)
                .build()
                .expect("valid oidc config"),
        )
        .email(
            EmailConfig::builder(
                "http://localhost:4000/auth/email",
                "+PCGPaLpbi9Dsewweeu7snxmPFt9t6h9NmY3Nrz8VtM=",
            )
            .product("Taskies")
            .recovery("http://localhost:4000/auth/recover")
            .new_accounts(Signups::Open)
            .build()
            .expect("valid email config"),
        );
    // The token port that computes what real clients bind to the server.
    let mut ports = fakes.ports();
    let settings = if let Some(crypto) = crypto {
        ports.mfa_crypto = Some(crypto);
        settings.mfa(
            MfaConfig::builder(MFA_KEY)
                .build()
                .expect("valid mfa config"),
        )
    } else {
        settings
    };
    let settings = settings.build().expect("valid auth config");
    if setup.is_some() {
        ports.opaque = Some(Arc::new(Server::new()));
    }
    use_real_vault(&mut ports);
    ports.keyed = Some(Arc::new(HmacHasher));
    ports.tokens = Arc::new(rsauth::ports::RandomTokens);
    let auth = RsAuth::builder()
        .ports(ports)
        .config(settings)
        .build()
        .await
        .expect("built");
    (app_on(config(), auth), fakes)
}

/// The app with passwords, and forward auth (rsauth ADR-021) from the reverse proxy at `proxy`.
/// `forward` off leaves its routes unmounted.
pub(crate) async fn forward_app(proxy: &str, forward: bool) -> Router {
    let mut methods = vec![AuthMethod::Password];
    if forward {
        methods.push(AuthMethod::Forward);
    }
    let settings = AuthConfig::builder()
        .public_url(PUBLIC_URL)
        .methods(methods)
        .setup_token(SETUP)
        .opaque_setup(Fakes::SETUP)
        .trusted_proxies(vec!["10.0.0.9".parse().expect("valid address")])
        .forward(
            ForwardConfig::builder("authelia", vec![proxy.parse().expect("valid address")])
                .build()
                .expect("valid forward config"),
        )
        .build()
        .expect("valid auth config");
    let auth = RsAuth::builder()
        .ports(Fakes::new().ports())
        .config(settings)
        .build()
        .await
        .expect("built");
    app_on(config(), auth)
}

/// The app with passwords and passkey sign-in (rsauth ADR-015), which needs two-factor
/// authentication with security keys for the relying party `example.com`; `passkey` off leaves
/// the passkey routes unmounted.
pub(crate) async fn passkey_app(passkey: bool) -> Router {
    let relying_party = WebAuthnConfig::builder("example.com", vec![PUBLIC_URL.to_owned()])
        .build()
        .expect("valid relying party");
    let mut methods = vec![AuthMethod::Password];
    if passkey {
        methods.push(AuthMethod::Passkey);
    }
    let settings = AuthConfig::builder()
        .public_url(PUBLIC_URL)
        .methods(methods)
        .setup_token(SETUP)
        .opaque_setup(Fakes::SETUP)
        .registration(Signups::Open)
        .mfa(
            MfaConfig::builder(MFA_KEY)
                .webauthn(relying_party)
                .build()
                .expect("valid mfa config"),
        )
        .build()
        .expect("valid auth config");
    let auth = RsAuth::builder()
        .ports(Fakes::new().ports())
        .config(settings)
        .build()
        .await
        .expect("built");
    app_on(config(), auth)
}

/// The app on rsauth's in-memory storage with the real OPAQUE server, a fresh setup, and the
/// key vault, for tests that run rsauth's Rust clients (OPAQUE and the vault) the web app binds.
pub(crate) async fn opaque_app() -> Router {
    opaque_app_on(&Fakes::new(), &generate_setup(), None).await
}

/// The app of [`opaque_app`] on the storage of `fakes`, with `setup` as `AUTH_OPAQUE_KEY` and
/// `previous` as `AUTH_OPAQUE_KEY_PREVIOUS`: two apps on the same fakes are one server before
/// and after a setup rotation (rsauth ADR-017).
pub(crate) async fn opaque_app_on(fakes: &Fakes, setup: &str, previous: Option<&str>) -> Router {
    opaque_server(fakes, setup, previous).await.0
}

/// The same authorized service instance for routes and jobs.
pub(crate) async fn opaque_server(
    fakes: &Fakes,
    setup: &str,
    previous: Option<&str>,
) -> (Router, RsAuth) {
    let mut settings = AuthConfig::builder()
        .public_url(PUBLIC_URL)
        .encryption(rsauth::EncryptionConfig::new(Fakes::ENCRYPTION_KEY).expect("test key"))
        .setup_token(SETUP)
        .opaque_setup(setup)
        .registration(Signups::Open);
    if let Some(previous) = previous {
        settings = settings.opaque_previous(previous);
    }
    let settings = settings.build().expect("valid auth config");
    let mut ports = fakes.ports();
    use_real_vault(&mut ports);
    ports.opaque = Some(Arc::new(Server::new()));
    // The token port also checks the proof that a sign-in is for this server.
    ports.tokens = Arc::new(rsauth::ports::RandomTokens);
    let auth = RsAuth::builder()
        .ports(ports)
        .config(settings)
        .build()
        .await
        .expect("built");
    (app_on(config(), auth.clone()), auth)
}

pub(crate) async fn app_with(config: AppConfig) -> Router {
    app_on(config, auth().await)
}

struct FixtureGroupKeys(RsAuth);

struct FixtureListWrites {
    auth: RsAuth,
    records: Arc<MemoryRecords>,
    reserved: Mutex<HashSet<Uuid>>,
}

#[async_trait::async_trait]
impl ListWrites for FixtureListWrites {
    async fn save(
        &self,
        principal: &Principal,
        changes: &ChangesInput,
        new: &[(Uuid, String)],
    ) -> Result<Changed, HttpError> {
        let mut reserved = self.reserved.lock().await;
        if new.iter().any(|(id, _)| reserved.contains(id)) {
            return Err(DomainError::business_rule(
                "The list key already exists.",
                "SHARING_CONFLICT",
            )
            .into());
        }
        let saved = self
            .auth
            .sharing()
            .change_groups(principal, changes)
            .await?;
        reserved.extend(new.iter().map(|(id, _)| *id));
        Ok(saved)
    }

    async fn decline_all(&self, principal: &Principal) -> Result<(), HttpError> {
        self.auth.sharing().decline_all(principal).await?;
        let user = principal.user_id.as_uuid();
        while let Some(invitation) = self.records.invitations(user, 0).await?.first() {
            self.records.decline(user, invitation.id).await?;
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl GroupLookup for FixtureGroupKeys {
    async fn group(&self, user: Uuid, group: &str) -> DomainResult<Option<VaultStatus>> {
        let Ok(id) = GroupId::parse(group, "group") else {
            return Ok(None);
        };
        let membership = self
            .0
            .sharing()
            .membership(id, UserId::from(user))
            .await
            .map_err(|error| DomainError::internal("api.test.groups.failed", error))?;
        Ok(membership.map(|member| member.status()))
    }
}

fn app_on(config: AppConfig, auth: RsAuth) -> Router {
    let db = taskies_database::create_pool(&config.db);
    let vaults = Arc::new(AuthVaults::new(auth.clone()));
    let records = Arc::new(
        MemoryRecords::default().with_group_keys(Arc::new(FixtureGroupKeys(auth.clone()))),
    );
    let blobs = Arc::new(MemoryBlobs::default());
    let backups = Arc::new(backup_service(
        &config,
        Ports {
            records: records.clone(),
            blobs: blobs.clone(),
            files: Arc::new(MemoryBlobs::default()),
            repository: Arc::new(records.backups.clone()),
            vaults,
        },
    ));
    let list_writes = Arc::new(FixtureListWrites {
        auth: auth.clone(),
        records: records.clone(),
        reserved: Mutex::default(),
    });
    app_with_list_writes(
        AppDependencies {
            config,
            db,
            auth,
            shares: records.clone(),
            records,
            blobs,
            backups,
        },
        None,
        list_writes,
    )
}

pub(crate) async fn app() -> Router {
    app_with(config()).await
}

pub(crate) struct TestResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Value,
}

pub(crate) async fn send(app: Router, request: Request<Body>) -> TestResponse {
    let response = app.oneshot(request).await.expect("infallible router");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes();
    TestResponse {
        status,
        headers,
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    }
}

pub(crate) async fn get(app: Router, uri: &str) -> TestResponse {
    let request = Request::builder()
        .uri(uri)
        .body(Body::empty())
        .expect("request");
    send(app, request).await
}

/// Sends `body` as JSON, with `token` as the bearer token when given.
pub(crate) async fn call(
    app: &Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> TestResponse {
    let mut request = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let request = match body {
        Some(body) => request
            .header("content-type", "application/json")
            .body(Body::from(body.to_string())),
        None => request.body(Body::empty()),
    }
    .expect("request");
    send(app.clone(), request).await
}

pub(crate) async fn email_captcha(app: &Router) -> String {
    let response = call(app, "GET", "/api/auth/email/captcha", None, None).await;
    assert_eq!(response.status, StatusCode::OK);
    let challenge = serde_json::from_value(response.body).expect("challenge");
    solve_captcha(&HmacHasher, &challenge)
}

/// Make the vault's initial sharing identity for the signed-in test account.
pub(crate) async fn vault_identity(app: &Router, token: &str, random: &mut dyn Random) -> Identity {
    let response = call(app, "GET", "/api/auth/me", Some(token), None).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    let account = response.body["data"]["id"].as_str().expect("account id");
    Identity::generate(random, account).expect("sharing identity")
}

pub(crate) async fn read_groups(
    app: &Router,
    token: &str,
    caller: Caller<'_>,
    trust: &mut Trust,
) -> (KeyRing, i64) {
    let mut ring = KeyRing::new();
    let mut round = ring.begin(caller.access, trust);
    loop {
        let path = format!("/api/auth/sharing/groups?{}", round.query());
        let fetched = call(app, "GET", &path, Some(token), None).await;
        assert_eq!(fetched.status, StatusCode::OK, "{}", fetched.body);
        let page: GroupPage = serde_json::from_value(fetched.body["data"].clone()).expect("page");
        if !round.add(caller.keys, page).expect("group page") {
            break;
        }
    }
    let revision = round.revision();
    let retry = ring.apply(caller, trust, round).expect("group round");
    assert!(retry.is_empty(), "groups needing retry: {retry:?}");
    (ring, revision)
}

/// Register a vault and its sharing identity through the same routes as the client.
pub(crate) async fn create_vault(app: &Router, token: &str, keys: &Keys) -> Identity {
    let identity = vault_identity(app, token, &mut OsRandom).await;
    let id = new_id(&mut OsRandom);
    let recovery = RecoveryKey::generate(&mut OsRandom);
    let slot = keys
        .recovery(&mut OsRandom, &id, "Recovery key", &recovery)
        .expect("slot");
    let vault = keys
        .create(&mut OsRandom, &identity, vec![slot], None, 1)
        .expect("vault");
    let response = call(
        app,
        "POST",
        "/api/auth/vault",
        Some(token),
        Some(json!(vault)),
    )
    .await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
    assert_eq!(response.body["data"]["kid"], keys.kid().to_string());
    identity
}

/// Create a server slot through the real RSAuth routes, keeping a device copy of the key.
pub(crate) async fn create_managed_vault(app: &Router, token: &str) -> Keys {
    let server = call(app, "GET", "/api/auth/vault/server", Some(token), None).await;
    let public = server.body["data"]["publicKey"]
        .as_str()
        .expect("server key");
    let keys = Keys::generate(&mut OsRandom);
    let identity = vault_identity(app, token, &mut OsRandom).await;
    let vault = keys
        .create(&mut OsRandom, &identity, vec![], Some(public), 1)
        .expect("vault");
    let created = call(
        app,
        "POST",
        "/api/auth/vault",
        Some(token),
        Some(json!(vault)),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    keys
}

/// A device-only owner and an unrelated person who has not yet created a vault.
pub(crate) async fn paired_accounts() -> (Router, String, String) {
    let app = opaque_app().await;
    let owner = opaque_sign_up(&app, "owner", PASSWORD).await;
    create_vault(&app, &owner, &taskies_crypto::testing::keys()).await;
    let other = opaque_sign_up(&app, "other", PASSWORD).await;
    (app, owner, other)
}

/// Sign up with the fixed vault key used by taskies_core::testing::e2ee.
pub(crate) async fn sign_up_with_vault(app: &Router, username: &str) -> String {
    let token = sign_up(app, username).await;
    create_vault(app, &token, &taskies_crypto::testing::keys()).await;
    token
}

/// A client of the API that listens at `address` and that people open at [`PUBLIC_URL`].
pub(crate) fn reach(address: SocketAddr) -> taskies_mcp::client::Server {
    let server = taskies_mcp::client::Server::new(&format!("http://{address}"));
    let server = server.expect("server").opened_at(PUBLIC_URL);
    server.expect("public address")
}

/// Registers an account over OPAQUE (the first one with the setup token) and returns its session
/// token. The fakes stand in for the OPAQUE client: their messages carry the password in the
/// clear, which only a test may do.
pub(crate) async fn sign_up(app: &Router, username: &str) -> String {
    let start = json!({
        "username": username,
        "registrationRequest": encode(&FakeOpaque::request()),
    });
    let started = call(
        app,
        "POST",
        "/api/auth/opaque/register/start",
        None,
        Some(start),
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let finish = json!({
        "registration": started.body["data"]["registration"],
        "displayName": username,
        "setupToken": SETUP,
        "registrationRecord": encode(&FakeOpaque::upload(PASSWORD)),
    });
    let response = call(
        app,
        "POST",
        "/api/auth/opaque/register/finish",
        None,
        Some(finish),
    )
    .await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
    response.body["data"]["token"]
        .as_str()
        .expect("token")
        .to_owned()
}

/// Signs in over OPAQUE with the fakes' messages and returns the answer of the finish.
pub(crate) async fn sign_in(app: &Router, username: &str, password: &str) -> TestResponse {
    let start = json!({
        "username": username,
        "credentialRequest": encode(&FakeOpaque::request()),
    });
    let started = call(
        app,
        "POST",
        "/api/auth/opaque/login/start",
        None,
        Some(start),
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let finish = json!({
        "login": started.body["data"]["login"],
        "credentialFinalization": encode(&FakeOpaque::finalization(password)),
        "serverProof": FakeOpaque::proof(PUBLIC_URL, password),
    });
    call(
        app,
        "POST",
        "/api/auth/opaque/login/finish",
        None,
        Some(finish),
    )
    .await
}

/// Tries wrong passwords for `username` until the server locks the account.
pub(crate) async fn lock_out(app: &Router, username: &str) {
    for _ in 0..50 {
        let (_, request) = Login::start("not the password at all").expect("starts");
        let start = json!({ "username": username, "credentialRequest": encode(&request) });
        let path = "/api/auth/opaque/login/start";
        let started = call(app, "POST", path, None, Some(start)).await;
        if started.status == StatusCode::TOO_MANY_REQUESTS {
            assert_eq!(started.body["code"], "ACCOUNT_LOCKED", "{}", started.body);
            return;
        }
        let finish = json!({
            "login": started.body["data"]["login"],
            "credentialFinalization": encode(&[7; 64]),
            "serverProof": encode(&[7; 32]),
        });
        let path = "/api/auth/opaque/login/finish";
        call(app, "POST", path, None, Some(finish)).await;
    }
    panic!("the account is not locked");
}

/// Starts a real OPAQUE sign-in and returns the client state with the start's answer.
pub(crate) async fn opaque_login_start(
    app: &Router,
    username: &str,
    password: &str,
) -> (Login, String, Vec<u8>) {
    let (login, request) = Login::start(password).expect("starts");
    let body = json!({ "username": username, "credentialRequest": encode(&request) });
    let started = call(
        app,
        "POST",
        "/api/auth/opaque/login/start",
        None,
        Some(body),
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let data = &started.body["data"];
    let token = data["login"].as_str().expect("login").to_owned();
    let response = data["credentialResponse"]
        .as_str()
        .and_then(rsauth::base64url::decode)
        .expect("credential response");
    (login, token, response)
}

/// Prove the password for login or for confirming an existing session.
pub(crate) async fn opaque_proof(app: &Router, username: &str, password: &str) -> Value {
    let (login, token, response) = opaque_login_start(app, username, password).await;
    let logged = login.finish(password, &response).expect("proves");
    json!({
        "login": token,
        "credentialFinalization": encode(&logged.finalization),
        "serverProof": rsauth::bind_to_server(PUBLIC_URL, &encode(&logged.session_key)).expect("valid server origin"),
    })
}

/// Registers an account on [`opaque_app`] with rsauth's OPAQUE client (the first one with the
/// setup token) and returns its session token.
pub(crate) async fn opaque_sign_up(app: &Router, username: &str, password: &str) -> String {
    opaque_sign_up_named(app, username, username, password).await
}

pub(crate) async fn opaque_sign_up_named(
    app: &Router,
    username: &str,
    name: &str,
    password: &str,
) -> String {
    let (registration, request) = Registration::start(password, 15).expect("starts");
    let start = json!({ "username": username, "registrationRequest": encode(&request) });
    let started = call(
        app,
        "POST",
        "/api/auth/opaque/register/start",
        None,
        Some(start),
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let response = started.body["data"]["registrationResponse"]
        .as_str()
        .and_then(rsauth::base64url::decode)
        .expect("registration response");
    let registered = registration.finish(password, &response).expect("finishes");
    let finish = json!({
        "registration": started.body["data"]["registration"],
        "displayName": name,
        "setupToken": SETUP,
        "registrationRecord": encode(&registered.upload),
    });
    let response = call(
        app,
        "POST",
        "/api/auth/opaque/register/finish",
        None,
        Some(finish),
    )
    .await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
    response.body["data"]["token"]
        .as_str()
        .expect("token")
        .to_owned()
}

fn use_real_vault(ports: &mut rsauth::ports::Ports) {
    let encryption = rsauth::EncryptionConfig::new(Fakes::ENCRYPTION_KEY).expect("test key");
    ports.vault.keys = rsauth::ports::VaultKeys::new(
        Arc::new(rsauth::ports::MfaCipher),
        Arc::new(rsauth::ports::VaultBoxes),
        &encryption,
    );
    ports.vault.digest = Arc::new(rsauth::ports::ShaDigest);
}
