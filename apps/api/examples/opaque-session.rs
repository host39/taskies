//! Registers a new account over OPAQUE (rsauth ADR-011) on a running API and signs it in, for the
//! Bruno smoke tests (`scripts/test-bruno.sh`): a collection cannot run an OPAQUE client, so this
//! plays the client with rsauth's Rust one and writes `<username> <token>` to stdout.
//!
//! `cargo run -p taskies-api --example opaque-session -- <base url> <setup token>`. The first
//! account of a database takes the setup token; later ones need `AUTH_REGISTRATION_OPEN=true`.

use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::Method;
use rsauth::base64url::{decode, encode};
use rsauth::opaque::Registration;
use serde_json::json;
use taskies_mcp::client::Server;

/// The password of the smoke test account; it never leaves this process.
const PASSWORD: &str = "correct horse battery";

type Failure = Box<dyn std::error::Error>;

async fn register(server: &Server, username: &str, setup: &str) -> Result<(), Failure> {
    let (registration, request) = Registration::start(PASSWORD)?;
    let body = json!({ "username": username, "registrationRequest": encode(&request) });
    let started = server
        .send(
            Method::POST,
            "api/auth/opaque/register/start",
            None,
            Some(&body),
        )
        .await?;
    if !started.ok() {
        return Err(started.error().into());
    }
    let data = &started.body["data"];
    let response = data["registrationResponse"]
        .as_str()
        .and_then(decode)
        .ok_or("the registration answer has no registration response")?;
    let upload = registration.finish(PASSWORD, &response)?.upload;
    let body = json!({
        "registration": data["registration"],
        "displayName": "Bruno",
        "setupToken": setup,
        "registrationRecord": encode(&upload),
    });
    let finished = server
        .send(
            Method::POST,
            "api/auth/opaque/register/finish",
            None,
            Some(&body),
        )
        .await?;
    if !finished.ok() {
        return Err(finished.error().into());
    }
    Ok(())
}

fn main() -> Result<(), Failure> {
    let mut args = std::env::args().skip(1);
    let base = args
        .next()
        .unwrap_or_else(|| "http://localhost:3000".to_owned());
    let setup = args.next().unwrap_or_default();
    let username = format!(
        "bruno_{}",
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis()
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let token = runtime.block_on(async {
        let server = Server::new(&base)?;
        register(&server, &username, &setup).await?;
        let token = taskies_mcp::commands::sign_in(&server, &username, PASSWORD).await?;
        Ok::<_, Failure>(token)
    })?;
    writeln!(std::io::stdout(), "{username} {}", token.as_str())?;
    Ok(())
}
