use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::json;
use taskies_database::{DbConfig, Env};
use taskies_middleware::REQUEST_ID_HEADER;

use crate::helpers::testing::{app, app_with, config, get, send};

#[tokio::test]
async fn root_returns_api_info() {
    let response = get(app().await, "/").await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body, json!({ "status": "ok" }));
}

#[tokio::test]
async fn health_returns_healthy_status() {
    let response = get(app().await, "/health").await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body, json!({ "status": "healthy" }));
}

#[tokio::test]
async fn ready_returns_503_when_the_database_is_unreachable() {
    let response = get(app().await, "/health/ready").await;
    assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        response.body,
        json!({ "status": "unhealthy", "database": "down" })
    );
}

#[tokio::test]
#[ignore = "requires Postgres; see the local checks in CLAUDE.md"]
async fn ready_returns_healthy_when_the_database_is_reachable() {
    let db = DbConfig::parse(&Env::load()).expect("DB_* variables are set");
    let response = get(
        app_with(crate::AppConfig { db, ..config() }).await,
        "/health/ready",
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(
        response.body,
        json!({ "status": "healthy", "database": "up" })
    );
}

#[tokio::test]
async fn echoes_the_incoming_request_id() {
    let request = Request::builder()
        .uri("/health")
        .header(REQUEST_ID_HEADER, "ray-health")
        .body(Body::empty())
        .expect("request");
    let response = send(app().await, request).await;
    assert_eq!(response.headers[REQUEST_ID_HEADER], "ray-health");
}

#[tokio::test]
async fn unknown_routes_return_the_error_envelope() {
    let response = get(app().await, "/missing").await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
    assert_eq!(response.body["error"], "Not found");
    assert_eq!(response.body["code"], "NOT_FOUND");
    assert!(response.body["requestId"].is_string());
}

#[tokio::test]
async fn api_health_reports_the_database() {
    let response = get(app().await, "/api/health").await;
    assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.body["database"], "down");
}

#[tokio::test]
async fn allows_the_web_dev_origin_with_a_bearer_token() {
    let request = Request::builder()
        .method("OPTIONS")
        .uri("/api/v1/sync")
        .header("origin", "http://localhost:4000")
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "authorization, content-type",
        )
        .body(Body::empty())
        .expect("request");
    let response = send(app().await, request).await;
    assert_eq!(
        response.headers["access-control-allow-origin"],
        "http://localhost:4000"
    );
    let allowed = response.headers["access-control-allow-headers"]
        .to_str()
        .expect("ascii");
    assert!(allowed.contains("authorization"), "{allowed}");
}

#[tokio::test]
async fn other_methods_return_the_error_envelope() {
    for (uri, status, code) in [
        (
            "/health",
            StatusCode::METHOD_NOT_ALLOWED,
            "METHOD_NOT_ALLOWED",
        ),
        (
            "/api/auth/me",
            StatusCode::METHOD_NOT_ALLOWED,
            "METHOD_NOT_ALLOWED",
        ),
        // Behind the guard, a caller without a token learns nothing about the methods.
        ("/api/v1/sync", StatusCode::UNAUTHORIZED, "UNAUTHORIZED"),
    ] {
        let request = Request::builder()
            .method("PUT")
            .uri(uri)
            .body(Body::empty())
            .expect("request");
        let response = send(app().await, request).await;
        assert_eq!(response.status, status, "{uri}");
        assert_eq!(response.body["code"], code, "{uri}");
        assert!(response.body["requestId"].is_string(), "{uri}");
    }
}
