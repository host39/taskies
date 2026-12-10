//! The MCP server over HTTP (`docs/mcp.md`, "HTTP"): MCP's Streamable HTTP transport at
//! `POST /mcp`, for AI clients that need a URL. It runs beside the API as a separate process and
//! reaches it as a sync client with each caller's own rsauth session token, like the stdio
//! bridge does with the profile's token; it never reads the database.
//!
//! It answers every request with one JSON object (no SSE stream, no sessions), which the
//! initialize-based protocol versions allow, so there is no GET stream: other methods get `405`.
//! An account with end-to-end encryption cannot be read here, by design: the data key belongs on
//! the person's device, so every tool call for one answers [`ENCRYPTED`].

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::header::{AUTHORIZATION, ORIGIN, WWW_AUTHENTICATE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use taskies_tools::rpc::{self, Call, MAX_BATCH, Outcome, Step, VERSIONS};
use tokio::sync::Mutex;

use crate::client::Server;
use crate::error::{BridgeError, BridgeResult};
use crate::records::Cache;
use crate::sync;

/// What every tool answers for an account with end-to-end encryption (`docs/e2ee.md`).
pub const ENCRYPTED: &str = "Your data is end-to-end encrypted, so this server cannot read it. Use taskies-mcp on your own device or the Taskies desktop app instead.";

/// The largest request body.
const BODY_LIMIT: usize = 1024 * 1024;

/// The most accounts whose records stay in memory; past it, the caches start over.
const ACCOUNTS: usize = 256;

/// The options of `taskies-mcp http`.
pub struct Options {
    /// The address to listen on.
    pub listen: SocketAddr,
    /// The Taskies API (`https://tasks.example.com`).
    pub server: String,
    /// Allow plain `http://` to a server that is not on this machine (a private network).
    pub plain: bool,
    /// Origins that may call it from a browser; any other `Origin` header is refused.
    pub origins: Vec<String>,
}

struct Hosted {
    server: Server,
    origins: Vec<String>,
    /// The records of each session, by the SHA-256 of its token.
    caches: Mutex<HashMap<[u8; 32], Arc<Mutex<Cache>>>>,
}

/// The session expired or was revoked: the whole request gets `401`.
struct Unauthorized;

/// Serves until the process gets `SIGTERM` or Ctrl-C.
pub async fn serve(options: Options) -> BridgeResult<()> {
    let server = if options.plain {
        Server::internal(&options.server)?
    } else {
        Server::new(&options.server)?
    };
    let listener = tokio::net::TcpListener::bind(options.listen)
        .await
        .map_err(|error| {
            BridgeError::Usage(format!("Cannot listen on {}: {error}", options.listen))
        })?;
    tracing::info!(listen = %options.listen, server = server.base(), "mcp.http.listening");
    let app = router(server, options.origins);
    axum::serve(listener, app)
        .with_graceful_shutdown(stop())
        .await
        .map_err(|error| BridgeError::Internal(error.to_string()))
}

/// The routes, for `serve` and tests.
pub fn router(server: Server, origins: Vec<String>) -> Router {
    let hosted = Arc::new(Hosted {
        server,
        origins,
        caches: Mutex::new(HashMap::new()),
    });
    Router::new()
        .route("/mcp", post(mcp))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .with_state(hosted)
}

async fn stop() {
    let interrupt = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = interrupt => {}
        () = terminate => {}
    }
}

async fn mcp(State(hosted): State<Arc<Hosted>>, headers: HeaderMap, body: Bytes) -> Response {
    // Web pages must not reach it through a person's browser (DNS rebinding, `docs/mcp.md`).
    if let Some(origin) = headers.get(ORIGIN)
        && !hosted
            .origins
            .iter()
            .any(|allowed| origin.as_bytes() == allowed.as_bytes())
    {
        return reply(
            StatusCode::FORBIDDEN,
            rpc::failure(Value::Null, rpc::INVALID_REQUEST, "Origin not allowed."),
        );
    }
    let Some(token) = bearer(&headers) else {
        return unauthorized();
    };
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return reply(StatusCode::BAD_REQUEST, rpc::unparsable());
    };
    if let Some(version) = headers
        .get("mcp-protocol-version")
        .and_then(|value| value.to_str().ok())
        && !VERSIONS.contains(&version)
        && message.get("method").and_then(Value::as_str) != Some("initialize")
    {
        return reply(StatusCode::BAD_REQUEST, rpc::unsupported(version));
    }
    let answer = match message {
        Value::Array(batch) if batch.is_empty() || batch.len() > MAX_BATCH => {
            return reply(StatusCode::BAD_REQUEST, rpc::oversized(batch.len()));
        }
        Value::Array(batch) => {
            let mut answers = Vec::new();
            for item in batch {
                match handle(&hosted, &token, item).await {
                    Ok(answer) => answers.extend(answer),
                    Err(Unauthorized) => return unauthorized(),
                }
            }
            (!answers.is_empty()).then_some(Value::Array(answers))
        }
        single => match handle(&hosted, &token, single).await {
            Ok(answer) => answer,
            Err(Unauthorized) => return unauthorized(),
        },
    };
    match answer {
        Some(answer) => axum::Json(answer).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?.trim();
    (!token.is_empty()).then(|| token.to_owned())
}

fn reply(status: StatusCode, body: Value) -> Response {
    (status, axum::Json(body)).into_response()
}

fn unauthorized() -> Response {
    let body = json!({ "error": { "message": "A valid Taskies session token is required.", "code": "UNAUTHORIZED" } });
    (
        StatusCode::UNAUTHORIZED,
        [(WWW_AUTHENTICATE, "Bearer")],
        axum::Json(body),
    )
        .into_response()
}

/// Answers one JSON-RPC message; `None` for notifications and responses (nothing to answer).
async fn handle(
    hosted: &Hosted,
    token: &str,
    message: Value,
) -> Result<Option<Value>, Unauthorized> {
    let call = match rpc::handle(message) {
        Step::Silent => return Ok(None),
        Step::Answer(answer) => return Ok(Some(answer)),
        Step::Call(call) => call,
    };
    let outcome = match tool(hosted, token, &call).await {
        Ok(outcome) => outcome,
        Err(BridgeError::Expired) => return Err(Unauthorized),
        Err(BridgeError::Locked) => Outcome::Refused(ENCRYPTED.to_owned()),
        Err(
            error @ (BridgeError::Network(_) | BridgeError::Internal(_) | BridgeError::Store(_)),
        ) => {
            tracing::error!(tool = %call.name, error = %error, "mcp.http.tool-failed");
            Outcome::Failed
        }
        Err(error) => Outcome::Refused(error.to_string()),
    };
    if let Outcome::Done(_) = outcome {
        tracing::info!(tool = %call.name, "mcp.http.tool-called");
    }
    Ok(Some(rpc::answer(call.id, &call.name, outcome)))
}

/// Runs a tool on the caller's records, unless the account has a vault.
async fn tool(hosted: &Hosted, token: &str, call: &Call) -> BridgeResult<Outcome> {
    // Every call asks the API first, so a revoked session never reads a cache.
    if sync::vault(&hosted.server, token).await?.is_some() {
        return Err(BridgeError::Locked);
    }
    let cache = {
        let mut caches = hosted.caches.lock().await;
        let key: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        if !caches.contains_key(&key) && caches.len() >= ACCOUNTS {
            caches.clear();
        }
        Arc::clone(
            caches
                .entry(key)
                .or_insert_with(|| Arc::new(Mutex::new(Cache::plain()))),
        )
    };
    let mut cache = cache.lock().await;
    sync::run(&hosted.server, token, &mut cache, call).await
}
