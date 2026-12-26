//! Registers a new account over OPAQUE (rsauth ADR-011) on a running API and signs it in, for the
//! Bruno smoke tests (`scripts/test-bruno.sh`): a collection cannot run an OPAQUE client, so this
//! plays the client with rsauth's Rust one and writes `<username> <token>` to stdout.
//!
//! `cargo run -p taskies-api --example opaque-session -- <base url> <setup token> <public url>`,
//! the last one the server's `AUTH_PUBLIC_URL`. The first account of a database takes the setup
//! token; later ones need `AUTH_REGISTRATION=open`.
//! It refuses any server but this machine's (`localhost`, `127.0.0.1`, `[::1]`), and the
//! account's password is random and never printed.

use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::Method;
use rsauth::base64url::{decode, encode};
use rsauth::opaque::Registration;
use serde_json::json;
use taskies_client::Api;
use taskies_mcp::client::Server;

type Failure = Box<dyn std::error::Error>;

async fn register(
    server: &Server,
    username: &str,
    password: &str,
    setup: &str,
) -> Result<(), Failure> {
    let (registration, request) = Registration::start(password)?;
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
    let upload = registration.finish(password, &response)?.upload;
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
    if base == "--generate-setup" {
        writeln!(std::io::stdout(), "{}", rsauth::opaque::generate_setup())?;
        return Ok(());
    }
    let setup = args.next().unwrap_or_default();
    let public = args.next().unwrap_or_else(|| base.clone());
    if !local(&base) {
        return Err(format!(
            "{base} is not this machine: this example only runs against a local API"
        )
        .into());
    }
    let password = format!("bruno-{}", uuid::Uuid::new_v4().simple());
    let username = format!(
        "bruno_{}",
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis()
    );
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let token = runtime.block_on(async {
        let server = Server::new(&base)?.opened_at(&public)?;
        register(&server, &username, &password, &setup).await?;
        let token = taskies_client::signin::password(&server, &username, &password, None, "bruno")
            .await?
            .session
            .token;
        Ok::<_, Failure>(token)
    })?;
    writeln!(std::io::stdout(), "{username} {}", token.as_str())?;
    Ok(())
}

/// Whether the base URL names this machine.
fn local(base: &str) -> bool {
    let rest = base
        .strip_prefix("http://")
        .or_else(|| base.strip_prefix("https://"))
        .unwrap_or("");
    let host = rest.split('/').next().unwrap_or("");
    let host = host.rsplit_once(':').map_or(host, |(name, port)| {
        if port.chars().all(|c| c.is_ascii_digit()) {
            name
        } else {
            host
        }
    });
    matches!(host, "localhost" | "127.0.0.1" | "[::1]")
}
