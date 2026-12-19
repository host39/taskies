use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, X_CONTENT_TYPE_OPTIONS};

use crate::helpers::testing::{app, get};

#[tokio::test]
async fn serves_the_openapi_document() {
    let response = get(app().await, "/doc").await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body["info"]["title"], "Taskies API");
    assert_eq!(
        response.body["info"]["license"]["name"],
        "PolyForm-Noncommercial-1.0.0"
    );
    assert!(response.body["paths"]["/health/ready"].is_object());
    assert!(response.body["components"]["schemas"]["ErrorResponse"].is_object());
    for path in [
        "/api/health",
        "/api/auth/opaque/login/start",
        "/api/v1/sync",
        "/api/v1/sync/status",
        "/api/v1/attachments/{id}",
        "/api/v1/records",
    ] {
        assert!(response.body["paths"][path].is_object(), "{path} missing");
    }
    assert!(response.body["components"]["securitySchemes"]["bearerAuth"].is_object());
}

#[tokio::test]
async fn json_routes_get_the_security_headers() {
    let response = get(app().await, "/doc").await;
    assert_eq!(
        response.headers[CONTENT_SECURITY_POLICY],
        "default-src 'none'; frame-ancestors 'none'"
    );
    assert_eq!(response.headers[X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(response.headers[CACHE_CONTROL], "no-store");
}

#[tokio::test]
async fn serves_no_swagger_ui() {
    assert_eq!(get(app().await, "/ui").await.status, StatusCode::NOT_FOUND);
}
