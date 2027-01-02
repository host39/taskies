use axum::Router;
use axum::body::Body;
use axum::routing::{get, post};
use tower::ServiceExt;

use super::*;

async fn slow() -> &'static str {
    tokio::time::sleep(REQUEST_TIMEOUT * 2).await;
    "late"
}

fn app() -> Router {
    Router::new()
        .route("/fast", get(|| async { "ok" }))
        .route("/slow", get(slow))
        .route("/api/v1/slow", get(slow))
        .route("/api/v1/attachments/{id}", get(slow).put(slow))
        .route("/api/v1/backups", get(slow).post(slow))
        .route("/api/v1/backups/{id}/restore", post(slow))
        .layer(axum::middleware::from_fn(deadline))
}

async fn status(method: Method, path: &str) -> StatusCode {
    let request = Request::builder()
        .uri(path)
        .method(method)
        .body(Body::empty())
        .expect("request");
    app().oneshot(request).await.expect("response").status()
}

#[tokio::test(start_paused = true)]
async fn answers_408_after_the_deadline() {
    assert_eq!(
        status(Method::GET, "/slow").await,
        StatusCode::REQUEST_TIMEOUT
    );
}

#[tokio::test(start_paused = true)]
async fn leaves_fast_requests_and_transfers_alone() {
    assert_eq!(status(Method::GET, "/fast").await, StatusCode::OK);
    assert_eq!(
        status(Method::GET, "/api/v1/slow").await,
        StatusCode::REQUEST_TIMEOUT
    );
    for (method, path) in [
        (Method::GET, "/api/v1/attachments/file"),
        (Method::PUT, "/api/v1/attachments/file"),
        (Method::POST, "/api/v1/backups"),
        (Method::POST, "/api/v1/backups/one/restore"),
    ] {
        assert_eq!(status(method, path).await, StatusCode::OK);
    }
    assert_eq!(
        status(Method::GET, "/api/v1/backups").await,
        StatusCode::REQUEST_TIMEOUT
    );
}

#[test]
fn only_transfer_and_backup_writes_get_the_long_deadline() {
    for (method, path, expected) in [
        ("PUT", "/api/v1/attachments/one", TRANSFER_TIMEOUT),
        ("DELETE", "/api/v1/attachments/one", REQUEST_TIMEOUT),
        ("POST", "/api/v1/backups", TRANSFER_TIMEOUT),
        ("GET", "/api/v1/backups", REQUEST_TIMEOUT),
        ("POST", "/api/v1/backups/one/restore", TRANSFER_TIMEOUT),
        ("GET", "/api/v1/backups/one/preview", REQUEST_TIMEOUT),
        ("POST", "/api/v1/sync", REQUEST_TIMEOUT),
        ("POST", "/api/v1/assistant", REQUEST_TIMEOUT),
    ] {
        let request = Request::builder()
            .uri(path)
            .method(method)
            .body(Body::empty())
            .unwrap();
        assert_eq!(limit(&request), expected);
    }
}
