//! Helpers for colocated route tests: the real app on rsauth's in-memory fakes and an in-memory
//! record store, so no test needs Postgres.

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use rsauth::testing::{FAKE_ISSUER, Fakes};
use rsauth::{AuthConfig, AuthMethod, EmailAccounts, EmailConfig, OidcConfig, RsAuth};
use serde_json::{Value, json};
use taskies_core::testing::{CountingIds, FixedClock, MemoryBlobs, MemoryRecords};
use taskies_core::{Environment, LogLevel};
use taskies_database::{DbConfig, DbSsl};
use tower::ServiceExt;

use crate::config::{AppConfig, AttachmentConfig, MailConfig};
use crate::{AppDependencies, create_app};

/// The setup token of the first account in tests.
pub const SETUP: &str = "a-long-enough-setup-token";

/// Local config whose database is unreachable (port 1), so readiness reports `down`.
pub fn config() -> AppConfig {
    AppConfig {
        environment: Environment::Local,
        host: "127.0.0.1".to_owned(),
        port: 3000,
        log_level: LogLevel::Error,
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
        attachments: AttachmentConfig {
            quota: 64,
            ..AttachmentConfig::default()
        },
        mail: MailConfig::Log { messages: false },
    }
}

/// rsauth on in-memory fakes, with open registration after the first (setup) account.
pub async fn auth() -> RsAuth {
    let config = AuthConfig::builder()
        .setup_token(SETUP)
        .registration_open(true)
        .vault(true)
        .build()
        .expect("valid auth config");
    RsAuth::builder()
        .ports(Fakes::new().ports())
        .config(config)
        .build()
        .await
        .expect("built")
}

/// rsauth on in-memory fakes with every sign-in method Taskies offers: passwords, OpenID Connect
/// (the fakes' issuer, named "Authelia"), and email (new accounts open). The fakes keep the mail
/// and accept the ID tokens a test registers.
pub async fn signin_app() -> (Router, Fakes) {
    let fakes = Fakes::new();
    let settings = AuthConfig::builder()
        .methods(vec![
            AuthMethod::Password,
            AuthMethod::Oidc,
            AuthMethod::Email,
        ])
        .setup_token(SETUP)
        .vault(true)
        .oidc(
            OidcConfig::builder(FAKE_ISSUER, "taskies")
                .name("Authelia")
                .build()
                .expect("valid oidc config"),
        )
        .email(
            EmailConfig::builder(
                "http://localhost:4000/auth/email",
                "+PCGPaLpbi9Dsewweeu7snxmPFt9t6h9NmY3Nrz8VtM=",
            )
            .product("Taskies")
            .new_accounts(EmailAccounts::Open)
            .build()
            .expect("valid email config"),
        )
        .build()
        .expect("valid auth config");
    let auth = RsAuth::builder()
        .ports(fakes.ports())
        .config(settings)
        .build()
        .await
        .expect("built");
    (app_on(config(), auth), fakes)
}

pub async fn app_with(config: AppConfig) -> Router {
    app_on(config, auth().await)
}

fn app_on(config: AppConfig, auth: RsAuth) -> Router {
    let db = taskies_database::create_pool(&config.db);
    create_app(AppDependencies {
        config,
        db,
        auth,
        records: Arc::new(MemoryRecords::default()),
        blobs: Arc::new(MemoryBlobs::default()),
        clock: Arc::new(FixedClock::new(1_796_378_400_000)),
        ids: Arc::new(CountingIds::default()),
    })
}

pub async fn app() -> Router {
    app_with(config()).await
}

pub struct TestResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Value,
}

pub async fn send(app: Router, request: Request<Body>) -> TestResponse {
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

pub async fn get(app: Router, uri: &str) -> TestResponse {
    let request = Request::builder()
        .uri(uri)
        .body(Body::empty())
        .expect("request");
    send(app, request).await
}

/// Sends `body` as JSON, with `token` as the bearer token when given.
pub async fn call(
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

/// Registers an account (the first one with the setup token) and returns its session token.
pub async fn sign_up(app: &Router, username: &str) -> String {
    let body = json!({
        "username": username,
        "password": "correct horse battery",
        "displayName": username,
        "setupToken": SETUP,
    });
    let response = call(app, "POST", "/api/auth/register", None, Some(body)).await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
    response.body["data"]["token"]
        .as_str()
        .expect("token")
        .to_owned()
}
