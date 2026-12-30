use axum::body::to_bytes;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use taskies_core::DomainError;
use taskies_middleware::error_handler::HttpError;

#[tokio::test]
async fn database_saturation_returns_a_typed_retryable_response() {
    let response = HttpError::from(DomainError::business_rule(
        "The database is busy. Try again shortly.",
        "DATABASE_BUSY",
    ))
    .into_response();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()[header::RETRY_AFTER], "2");
    let bytes = to_bytes(response.into_body(), 4096).await.expect("body");
    let body: serde_json::Value = serde_json::from_slice(&bytes).expect("JSON response");
    assert_eq!(body["code"], "DATABASE_BUSY");
}
