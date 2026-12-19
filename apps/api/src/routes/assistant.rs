//! An authenticated relay to the provider configured by the Taskies server operator.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing};
use http_body_util::{BodyExt, Full, Limited};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::{Client, connect::HttpConnector};
use hyper_util::rt::TokioExecutor;
use rustls::{ClientConfig, RootCertStore};
use serde_json::{Value, json};
use taskies_middleware::{Caller, JsonBody};
use tokio::sync::Semaphore;
use utoipa_axum::router::OpenApiRouter;

use crate::config::{AppState, AssistantKind};

type Transport = Client<HttpsConnector<HttpConnector>, Full<Bytes>>;
static CLIENT: OnceLock<Option<Transport>> = OnceLock::new();
static STREAMS: Semaphore = Semaphore::const_new(8);

pub fn router() -> OpenApiRouter<AppState> {
    OpenApiRouter::from(Router::new().route("/v1/assistant", routing::get(provider).post(relay)))
}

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

async fn relay(
    State(state): State<AppState>,
    _caller: Caller,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, StatusCode> {
    let config = state
        .config
        .assistant
        .as_ref()
        .ok_or(StatusCode::NOT_FOUND)?;
    let body = request_body(body, &config.model, config.kind).ok_or(StatusCode::BAD_REQUEST)?;
    let permit = STREAMS
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let mut request = hyper::Request::post(config.endpoint.as_str())
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "text/event-stream");
    if config.kind == AssistantKind::Anthropic {
        request = request.header("anthropic-version", "2023-06-01");
    }
    if let Some(key) = &config.key {
        request = match config.kind {
            AssistantKind::Anthropic => request.header("x-api-key", key),
            AssistantKind::Compatible => {
                let mut value = HeaderValue::from_str(&format!(
                    "Bearer {}",
                    key.to_str().map_err(|_| StatusCode::BAD_GATEWAY)?
                ))
                .map_err(|_| StatusCode::BAD_GATEWAY)?;
                value.set_sensitive(true);
                request.header(header::AUTHORIZATION, value)
            }
        };
    }
    let request = request
        .body(Full::new(Bytes::from(body.to_string())))
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let client = CLIENT
        .get_or_init(transport)
        .as_ref()
        .ok_or(StatusCode::BAD_GATEWAY)?;
    let response = tokio::time::timeout(Duration::from_secs(30), client.request(request))
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    let event_stream = response
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|value| value.as_bytes().starts_with(b"text/event-stream"));
    if !response.status().is_success() || !event_stream {
        return Err(StatusCode::BAD_GATEWAY);
    }

    let body = Limited::new(response.into_body(), 8 * 1024 * 1024);
    let stream = futures_util::stream::unfold(Some((body, permit)), |state| async move {
        let (mut body, permit) = state?;
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(60), body.frame()).await;
            match frame {
                Ok(Some(Ok(frame))) => {
                    if let Ok(bytes) = frame.into_data() {
                        return Some((Ok(bytes), Some((body, permit))));
                    }
                }
                Ok(None) => return None,
                _ => {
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

fn request_body(body: Value, model: &str, kind: AssistantKind) -> Option<Value> {
    let messages = body.get("messages")?.as_array()?;
    let mut request =
        json!({ "model": model, "stream": true, "messages": messages, "max_tokens": 4096 });
    for key in ["tools", "system"] {
        if let Some(value) = body.get(key) {
            if key == "tools" || kind == AssistantKind::Anthropic {
                request[key] = value.clone();
            }
        }
    }
    Some(request)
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
mod tests {
    use super::*;
    use axum::extract::Json;
    use axum::http::{HeaderMap, Request};
    use tower::ServiceExt;

    use crate::config::AssistantConfig;
    use crate::helpers::testing::{app, app_with, call, config, sign_up};

    #[tokio::test]
    async fn requires_a_session_and_is_off_until_configured() {
        let app = app().await;
        for method in ["GET", "POST"] {
            let response = call(&app, method, "/api/v1/assistant", None, Some(json!({}))).await;
            assert_eq!(response.status, StatusCode::UNAUTHORIZED);
        }
        let token = sign_up(&app, "assistant_user").await;
        let response = call(&app, "GET", "/api/v1/assistant", Some(&token), None).await;
        assert_eq!(response.status, StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn relays_the_stream_with_the_operator_model_and_key() {
        async fn upstream(headers: HeaderMap, Json(body): Json<Value>) -> impl IntoResponse {
            assert_eq!(headers[header::AUTHORIZATION], "Bearer provider-fixture");
            assert_eq!(body["model"], "operator-model");
            assert_eq!(body["stream"], true);
            assert_eq!(body["max_tokens"], 4096);
            assert!(body.get("customOption").is_none());
            (
                [(header::CONTENT_TYPE, "text/event-stream")],
                "data: [DONE]\n\n",
            )
        }
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("test server");
        let endpoint = format!(
            "http://{}/chat/completions",
            socket.local_addr().expect("address")
        );
        let peer = tokio::spawn(async move {
            axum::serve(
                socket,
                Router::new().route("/chat/completions", routing::post(upstream)),
            )
            .await
            .expect("serve fake provider");
        });
        let mut key = HeaderValue::from_static("provider-fixture");
        key.set_sensitive(true);
        let app = app_with(crate::AppConfig {
            assistant: Some(AssistantConfig {
                kind: AssistantKind::Compatible,
                name: "Team model".to_owned(),
                model: "operator-model".to_owned(),
                endpoint: endpoint.parse().expect("URL"),
                key: Some(key),
            }),
            ..config()
        })
        .await;
        let token = sign_up(&app, "assistant_user").await;
        let metadata = call(&app, "GET", "/api/v1/assistant", Some(&token), None).await;
        assert_eq!(
            metadata.body,
            json!({"kind":"compatible", "model":"operator-model", "name":"Team model"})
        );

        let body = json!({"model":"different-model", "messages":[], "stream":false, "max_tokens":90000, "customOption":true});
        let request = Request::post("/api/v1/assistant")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .expect("request");
        let reply = app.oneshot(request).await.expect("reply");
        assert_eq!(reply.status(), StatusCode::OK);
        let body = reply
            .into_body()
            .collect()
            .await
            .expect("response stream")
            .to_bytes();
        assert_eq!(body, "data: [DONE]\n\n");
        peer.abort();
    }
}
