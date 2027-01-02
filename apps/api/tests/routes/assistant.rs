use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;
use axum::extract::Json;
use axum::http::{HeaderMap, Request};
use axum::{Router, routing};
use futures_util::{StreamExt, stream};
use tokio::sync::Notify;
use tower::ServiceExt;

use crate::config::AssistantConfig;
use crate::helpers::testing::{app, app_with, call, config, sign_up};

#[test]
fn provider_kinds_use_the_wire_names() {
    for name in ["anthropic", "compatible"] {
        let kind: AssistantKind = serde_json::from_value(json!(name)).unwrap();
        assert_eq!(json!(kind), name);
    }
    assert!(serde_json::from_value::<AssistantKind>(json!("openai")).is_err());
}

#[test]
fn passes_only_tools_that_the_app_runs() {
    let passes = |kind, tool: &Value| {
        request_body(json!({"messages": [], "tools": [tool]}), "model", kind).is_some()
    };
    let named = json!({"name": "get_today", "input_schema": {"type": "object"}});
    let custom = json!({"type": "custom", "name": "get_today"});
    let function = json!({"type": "function", "function": {"name": "get_today"}});
    let other = json!({"type": "other", "name": "get_today"});
    for (tool, anthropic, compatible) in [
        (named, true, false),
        (custom, true, false),
        (function, false, true),
        (other, false, false),
    ] {
        assert_eq!(passes(AssistantKind::Anthropic, &tool), anthropic, "{tool}");
        assert_eq!(
            passes(AssistantKind::Compatible, &tool),
            compatible,
            "{tool}"
        );
    }
}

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
    let response = call(
        &app,
        "POST",
        "/api/v1/assistant",
        Some(&token),
        Some(json!({"messages": []})),
    )
    .await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
    assert_eq!(response.body["code"], "ASSISTANT_OFF");
    assert!(response.body["requestId"].is_string());
}

async fn assistant_app(provider: Router, requests: u32) -> (Router, tokio::task::JoinHandle<()>) {
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("test server");
    let endpoint = format!(
        "http://{}/chat/completions",
        socket.local_addr().expect("address")
    );
    let peer = tokio::spawn(async move {
        axum::serve(socket, provider)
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
            requests,
        }),
        ..config()
    })
    .await;
    (app, peer)
}

#[tokio::test]
async fn an_account_has_a_limited_number_of_requests_in_an_hour() {
    async fn upstream(State(answers): State<Arc<AtomicUsize>>) -> impl IntoResponse {
        answers.fetch_add(1, Ordering::Relaxed);
        (
            [(header::CONTENT_TYPE, "text/event-stream")],
            "data: [DONE]\n\n",
        )
    }
    let answers = Arc::new(AtomicUsize::new(0));
    let provider = Router::new()
        .route("/chat/completions", routing::post(upstream))
        .with_state(answers.clone());
    let (app, peer) = assistant_app(provider, 2).await;
    let token = sign_up(&app, "assistant_user").await;
    let other = sign_up(&app, "other_user").await;
    let ask = |token: String, body: Value| {
        let app = app.clone();
        async move { call(&app, "POST", "/api/v1/assistant", Some(&token), Some(body)).await }
    };
    let messages = |content: &str| json!({"messages": [{"role": "user", "content": content}]});

    // A refused request does not count.
    let invalid = ask(token.clone(), json!({})).await;
    assert_eq!(invalid.status, StatusCode::BAD_REQUEST);
    let large = ask(token.clone(), messages(&"a".repeat(BODY_LIMIT))).await;
    assert_eq!(large.status, StatusCode::PAYLOAD_TOO_LARGE);

    let long = messages(&"a".repeat(BODY_LIMIT - 1024));
    for body in [long, messages("Hello")] {
        assert_eq!(ask(token.clone(), body).await.status, StatusCode::OK);
    }
    let refused = ask(token.clone(), messages("Hello")).await;
    assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(refused.body["code"], "ASSISTANT_RATE_LIMITED");
    assert_eq!(
        refused.body["error"],
        "You have reached the hourly limit of the AI helper. Try again in 60 min."
    );
    let wait = refused.body["details"]["retryAfterSecs"].as_u64();
    assert!(wait.is_some_and(|wait| (3_500..=3_600).contains(&wait)));

    let independent = ask(other, messages("Hello")).await;
    assert_eq!(independent.status, StatusCode::OK);
    assert_eq!(answers.load(Ordering::Relaxed), 3);
    peer.abort();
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
    let provider = Router::new().route("/chat/completions", routing::post(upstream));
    let (app, peer) = assistant_app(provider, 10).await;
    let token = sign_up(&app, "assistant_user").await;
    let metadata = call(&app, "GET", "/api/v1/assistant", Some(&token), None).await;
    assert_eq!(
        metadata.body,
        json!({"kind":"compatible", "model":"operator-model", "name":"Team model"})
    );

    let body = json!({"model":"different-model", "messages":[], "stream":false, "max_tokens":90000, "customOption":true});
    let request = |token: &str| {
        Request::post("/api/v1/assistant")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .expect("request")
    };
    let other = sign_up(&app, "other_user").await;
    let pending = app.clone().oneshot(request(&token)).await.expect("reply");
    assert_eq!(pending.status(), StatusCode::OK);
    // Keep a response body open while the other account starts its own answer.
    let busy = app.clone().oneshot(request(&token)).await.expect("busy");
    assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
    let independent = app
        .clone()
        .oneshot(request(&other))
        .await
        .expect("independent");
    assert_eq!(independent.status(), StatusCode::OK);
    drop(pending);
    let reply = app.oneshot(request(&token)).await.expect("retry");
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

#[tokio::test]
async fn signing_out_ends_a_pending_assistant_stream_before_the_next_event() {
    async fn upstream(State(release): State<Arc<Notify>>) -> impl IntoResponse {
        let first = stream::once(async { Ok::<_, std::convert::Infallible>("data: first\n\n") });
        let later = stream::once(async move {
            release.notified().await;
            Ok("data: later\n\n")
        });
        (
            [(header::CONTENT_TYPE, "text/event-stream")],
            Body::from_stream(first.chain(later)),
        )
    }

    let release = Arc::new(Notify::new());
    let provider = Router::new()
        .route("/chat/completions", routing::post(upstream))
        .with_state(release.clone());
    let (app, peer) = assistant_app(provider, 10).await;
    let token = sign_up(&app, "assistant_user").await;
    let request = Request::post("/api/v1/assistant")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"messages": []}).to_string()))
        .expect("request");
    let reply = app.clone().oneshot(request).await.expect("reply");
    assert_eq!(reply.status(), StatusCode::OK);
    let mut body = reply.into_body();
    let first = tokio::time::timeout(Duration::from_secs(5), body.frame())
        .await
        .expect("first event before provider finishes")
        .expect("first frame")
        .expect("stream")
        .into_data()
        .expect("data");
    assert_eq!(first, "data: first\n\n");

    let logout = call(&app, "POST", "/api/auth/logout", Some(&token), None).await;
    assert!(logout.status.is_success(), "{}", logout.body);
    release.notify_one();
    let next = tokio::time::timeout(Duration::from_secs(5), body.frame())
        .await
        .expect("stream ends after logout");
    assert!(next.is_none(), "no later event after logout");
    peer.abort();
}

struct LogOutput(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for LogOutput {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("log buffer").extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn capture_logs() -> (Arc<Mutex<Vec<u8>>>, tracing::subscriber::DefaultGuard) {
    let output = Arc::new(Mutex::new(Vec::new()));
    let writes = output.clone();
    let subscriber = tracing_subscriber::fmt()
        .without_time()
        .with_ansi(false)
        .with_writer(move || LogOutput(writes.clone()))
        .finish();
    (output, tracing::subscriber::set_default(subscriber))
}

#[tokio::test]
async fn logs_the_provider_status_without_credentials_or_chat_text() {
    let provider = Router::new().route(
        "/chat/completions",
        routing::post(|| async { (StatusCode::UNAUTHORIZED, "private provider failure detail") }),
    );
    let (app, peer) = assistant_app(provider, 10).await;
    let token = sign_up(&app, "assistant_log").await;
    let (output, _logs) = capture_logs();
    let response = call(
        &app,
        "POST",
        "/api/v1/assistant",
        Some(&token),
        Some(json!({"messages": [{"role":"user", "content":"private chat text"}]})),
    )
    .await;
    assert_eq!(response.status, StatusCode::BAD_GATEWAY);
    assert_eq!(response.body["code"], "ASSISTANT_PROVIDER_UNAVAILABLE");

    let log = String::from_utf8(output.lock().expect("log buffer").clone()).expect("UTF-8");
    assert!(log.contains("api.assistant.provider.failed"), "{log}");
    assert!(log.contains("cause=\"provider_status\""), "{log}");
    assert!(log.contains("status=401"), "{log}");
    for private in [
        "provider-fixture",
        "private chat text",
        "private provider failure detail",
        token.as_str(),
    ] {
        assert!(
            !log.contains(private),
            "the provider log contains private data"
        );
    }
    peer.abort();
}

#[tokio::test]
async fn logs_a_broken_provider_stream_without_copying_its_content() {
    let release = Arc::new(Notify::new());
    let provider = Router::new()
        .route(
            "/chat/completions",
            routing::post(async |State(release): State<Arc<Notify>>| {
                let first = stream::once(async {
                    Ok::<_, std::io::Error>("data: private stream text\n\n")
                });
                let rest = stream::once(async move {
                    release.notified().await;
                    Err(std::io::Error::other("private upstream error"))
                });
                (
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    Body::from_stream(first.chain(rest)),
                )
            }),
        )
        .with_state(release.clone());
    let (app, peer) = assistant_app(provider, 10).await;
    let token = sign_up(&app, "assistant_stream_log").await;
    let (output, _logs) = capture_logs();
    let request = Request::post("/api/v1/assistant")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"messages":[]}"#))
        .expect("request");
    let response = app.oneshot(request).await.expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body().into_data_stream();
    let first = body.next().await.expect("first event").expect("event");
    assert_eq!(first, "data: private stream text\n\n");
    release.notify_one();
    assert!(body.next().await.expect("stream failure").is_err());

    let log = String::from_utf8(output.lock().expect("log buffer").clone()).expect("UTF-8");
    assert!(log.contains("api.assistant.provider.failed"), "{log}");
    assert!(log.contains("cause=\"stream_read_failed\""), "{log}");
    assert!(log.contains("status=200"), "{log}");
    assert!(!log.contains("private stream text"));
    assert!(!log.contains("private upstream error"));
    peer.abort();
}
