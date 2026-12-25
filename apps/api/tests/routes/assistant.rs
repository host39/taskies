use super::*;
use axum::extract::Json;
use axum::http::{HeaderMap, Request};
use axum::{Router, routing};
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
