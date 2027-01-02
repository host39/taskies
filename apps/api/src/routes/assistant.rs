//! An authenticated relay to the provider configured by the Taskies server operator.

use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use http_body_util::{BodyExt, Full, Limited};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::{Client, connect::HttpConnector};
use hyper_util::rt::TokioExecutor;
use rustls::{ClientConfig, RootCertStore};
use serde_json::{Value, json};
use taskies_contracts::ErrorResponse;
use taskies_middleware::{Caller, HttpError, JsonBody, Session};
use tokio::sync::Semaphore;
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::config::{AppState, AssistantKind};

type Transport = Client<HttpsConnector<HttpConnector>, Full<Bytes>>;
static CLIENT: OnceLock<Option<Transport>> = OnceLock::new();
static STREAMS: Semaphore = Semaphore::const_new(8);
/// Room for the tools and twelve answers of 4,096 tokens, the most the app takes for a message.
pub(super) const BODY_LIMIT: usize = 512 * 1024;

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new().routes(routes!(provider, relay))
}

/// Returns the configured assistant's public metadata.
#[utoipa::path(
    get,
    path = "/v1/assistant",
    tag = "assistant",
    security(("bearerAuth" = [])),
    responses(
        (status = OK, description = "Public provider metadata", body = Value),
        (status = NO_CONTENT, description = "No provider is configured"),
        (status = UNAUTHORIZED, description = "Sign-in required", body = ErrorResponse),
    ),
)]
async fn provider(State(state): State<AppState>, _caller: Caller) -> Response {
    let Some(config) = &state.config.assistant else {
        return StatusCode::NO_CONTENT.into_response();
    };
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "kind": config.kind, "name": config.name, "model": config.model })),
    )
        .into_response()
}

/// Streams a response from the operator's configured provider.
#[utoipa::path(
    post,
    path = "/v1/assistant",
    tag = "assistant",
    security(("bearerAuth" = [])),
    request_body = Value,
    responses(
        (status = OK, description = "Provider event stream", body = String, content_type = "text/event-stream"),
        (status = BAD_REQUEST, description = "Invalid assistant request", body = ErrorResponse),
        (status = UNAUTHORIZED, description = "Sign-in required", body = ErrorResponse),
        (status = NOT_FOUND, description = "No provider is configured", body = ErrorResponse),
        (status = PAYLOAD_TOO_LARGE, description = "A body over 512 KiB", body = ErrorResponse),
        (status = TOO_MANY_REQUESTS, description = "The assistant is busy (`ASSISTANT_BUSY`), or the account used up its requests for this hour (`ASSISTANT_RATE_LIMITED`)", body = ErrorResponse),
        (status = BAD_GATEWAY, description = "Provider request failed", body = ErrorResponse),
        (status = GATEWAY_TIMEOUT, description = "The provider timed out", body = ErrorResponse),
    ),
)]
async fn relay(
    State(state): State<AppState>,
    caller: Caller,
    session: Session,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, HttpError> {
    let config = state.config.assistant.as_ref().ok_or_else(|| {
        assistant_error(
            StatusCode::NOT_FOUND,
            "The assistant is not configured",
            "ASSISTANT_OFF",
        )
    })?;
    let kind = config.kind;
    let body = request_body(body, &config.model, kind).ok_or_else(|| {
        assistant_error(
            StatusCode::BAD_REQUEST,
            "Expected an array of messages, and only tools that the app runs",
            "VALIDATION_ERROR",
        )
    })?;
    let permit = STREAMS.try_acquire().map_err(|_| assistant_busy())?;
    let mut request = hyper::Request::post(config.endpoint.as_str())
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "text/event-stream");
    if kind == AssistantKind::Anthropic {
        request = request.header("anthropic-version", "2023-06-01");
    }
    if let Some(key) = &config.key {
        request = match kind {
            AssistantKind::Anthropic => request.header("x-api-key", key),
            AssistantKind::Compatible => {
                let mut value = HeaderValue::from_str(&format!(
                    "Bearer {}",
                    key.to_str().map_err(|_| provider_unavailable(
                        kind,
                        "invalid_api_key",
                        None
                    ))?
                ))
                .map_err(|_| provider_unavailable(kind, "invalid_api_key", None))?;
                value.set_sensitive(true);
                request.header(header::AUTHORIZATION, value)
            }
        };
    }
    let request = request
        .body(Full::new(Bytes::from(body.to_string())))
        .map_err(|_| provider_unavailable(kind, "invalid_request", None))?;
    let client = CLIENT
        .get_or_init(transport)
        .as_ref()
        .ok_or_else(|| provider_unavailable(kind, "transport_init", None))?;
    session.check(&state.auth).await?;
    state
        .answers
        .count(caller.user_id, Instant::now())
        .map_err(limit_reached)?;
    let response = tokio::time::timeout(Duration::from_secs(30), client.request(request))
        .await
        .map_err(|_| {
            log_provider_failure(kind, "request_timeout", None);
            assistant_error(
                StatusCode::GATEWAY_TIMEOUT,
                "The assistant provider timed out",
                "ASSISTANT_PROVIDER_TIMEOUT",
            )
        })?
        .map_err(|error| {
            let cause = if error.is_connect() {
                "connect_failed"
            } else {
                "request_failed"
            };
            provider_unavailable(kind, cause, None)
        })?;
    let status = response.status();
    if status == StatusCode::TOO_MANY_REQUESTS {
        log_provider_failure(kind, "provider_status", Some(status));
        return Err(assistant_busy());
    }
    if !status.is_success() {
        return Err(provider_unavailable(kind, "provider_status", Some(status)));
    }
    let event_stream = response
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|value| value.as_bytes().starts_with(b"text/event-stream"));
    if !event_stream {
        return Err(provider_unavailable(
            kind,
            "unexpected_content_type",
            Some(status),
        ));
    }

    let body = Limited::new(response.into_body(), 8 * 1024 * 1024);
    let pending = Some((body, permit, session, state.auth));
    let stream = futures_util::stream::unfold(pending, move |state| async move {
        let (mut body, permit, session, auth) = state?;
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(60), body.frame()).await;
            match frame {
                Ok(Some(Ok(frame))) => {
                    if let Ok(bytes) = frame.into_data() {
                        // The session may have ended while waiting for the provider.
                        // Headers are already sent, so a failed check closes the stream.
                        session.check(&auth).await.ok()?;
                        return Some((Ok(bytes), Some((body, permit, session, auth))));
                    }
                }
                Ok(None) => return None,
                failure => {
                    let cause = match failure {
                        Err(_) => "stream_timeout",
                        Ok(Some(Err(error))) if error.is::<http_body_util::LengthLimitError>() => {
                            "stream_limit"
                        }
                        _ => "stream_read_failed",
                    };
                    log_provider_failure(kind, cause, Some(status));
                    return Some((
                        Err(std::io::Error::other("Assistant stream ended early")),
                        None,
                    ));
                }
            }
        }
    });
    Ok((
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}

fn assistant_error(status: StatusCode, message: &str, code: &str) -> HttpError {
    HttpError::Status {
        status,
        body: Box::new(ErrorResponse::new(message, code)),
    }
}

fn assistant_busy() -> HttpError {
    assistant_error(
        StatusCode::TOO_MANY_REQUESTS,
        "The assistant is busy. Try again shortly",
        "ASSISTANT_BUSY",
    )
}

fn limit_reached(wait: Duration) -> HttpError {
    let seconds = wait.as_secs().max(1);
    let minutes = seconds.div_ceil(60);
    let mut body = ErrorResponse::new(
        format!("You have reached the hourly limit of the AI helper. Try again in {minutes} min."),
        "ASSISTANT_RATE_LIMITED",
    );
    body.details = Some([("retryAfterSecs".to_owned(), json!(seconds))].into());
    HttpError::Status {
        status: StatusCode::TOO_MANY_REQUESTS,
        body: Box::new(body),
    }
}

fn log_provider_failure(kind: AssistantKind, cause: &'static str, status: Option<StatusCode>) {
    tracing::warn!(
        provider = ?kind,
        cause,
        status = status.map(|value| value.as_u16()),
        "api.assistant.provider.failed"
    );
}

fn provider_unavailable(
    kind: AssistantKind,
    cause: &'static str,
    status: Option<StatusCode>,
) -> HttpError {
    log_provider_failure(kind, cause, status);
    assistant_error(
        StatusCode::BAD_GATEWAY,
        "The assistant provider could not complete the request",
        "ASSISTANT_PROVIDER_UNAVAILABLE",
    )
}

fn request_body(body: Value, model: &str, kind: AssistantKind) -> Option<Value> {
    let messages = body.get("messages")?.as_array()?;
    if let Some(tools) = body.get("tools")
        && !tools.as_array()?.iter().all(|tool| runs_in_app(tool, kind))
    {
        return None;
    }
    let mut request =
        json!({ "model": model, "stream": true, "messages": messages, "max_tokens": 4096 });
    for key in ["tools", "system"] {
        if let Some(value) = body.get(key)
            && (key == "tools" || kind == AssistantKind::Anthropic)
        {
            request[key] = value.clone();
        }
    }
    Some(request)
}

/// Whether the app runs the tool, and not the provider.
fn runs_in_app(tool: &Value, kind: AssistantKind) -> bool {
    let named = tool.get("type");
    match kind {
        AssistantKind::Anthropic => named.is_none_or(|name| name == "custom"),
        AssistantKind::Compatible => named.is_some_and(|name| name == "function"),
    }
}

fn transport() -> Option<Transport> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .ok()?
    .with_root_certificates(roots)
    .with_no_client_auth();
    let mut http = HttpConnector::new();
    http.enforce_http(false);
    http.set_connect_timeout(Some(Duration::from_secs(10)));
    let https = HttpsConnectorBuilder::new()
        .with_tls_config(config)
        .https_or_http()
        .enable_http1()
        .wrap_connector(http);
    Some(Client::builder(TokioExecutor::new()).build(https))
}

#[cfg(test)]
#[path = "../../tests/routes/assistant.rs"]
mod tests;
