use std::convert::Infallible;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use futures_util::StreamExt;
use futures_util::stream::once;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use taskies_core::max_upload;
use tower::ServiceExt;

use crate::helpers::testing::{PASSWORD, app, call, sign_in, sign_up};

fn unread() -> Body {
    let chunks =
        futures_util::stream::poll_fn(|_| -> std::task::Poll<Option<Result<&str, Infallible>>> {
            panic!("preflight must not poll the body");
        });
    Body::from_stream(chunks)
}

const HELLO_SHA: &str = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

fn record(id: &str, name: &str, mime_type: &str) -> Value {
    json!({
        "kind": "attachments",
        "id": id,
        "data": {
            "id": id, "taskId": "t1", "name": name, "mimeType": mime_type, "size": 5,
            "sha256": HELLO_SHA, "createdAt": 1, "updatedAt": 1
        },
        "updatedAt": 1,
        "base": null,
    })
}

async fn push(app: &Router, token: &str, change: Value) {
    let body = json!({ "push": [change] });
    let response = call(app, "POST", "/api/v1/sync", Some(token), Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert_eq!(response.body["rejected"], json!([]), "{}", response.body);
}

struct Raw {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    bytes: Vec<u8>,
}

async fn raw(app: &Router, method: &str, uri: &str, token: &str, body: &'static [u8]) -> Raw {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/octet-stream")
        .body(Body::from(body))
        .expect("request");
    let response = app.clone().oneshot(request).await.expect("infallible");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Raw {
        status,
        headers,
        bytes,
    }
}

fn json_body(response: &Raw) -> Value {
    serde_json::from_slice(&response.bytes).unwrap_or(Value::Null)
}

#[tokio::test]
async fn needs_a_signed_in_caller() {
    let app = app().await;
    for method in ["PUT", "GET", "DELETE"] {
        let response = call(&app, method, "/api/v1/attachments/a1", None, None).await;
        assert_eq!(response.status, StatusCode::UNAUTHORIZED, "{method}");
    }
}

#[tokio::test]
async fn uploads_and_downloads_as_an_attachment() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    push(&app, &token, record("a1", "Grüße \"x\".txt", "text/plain")).await;

    let uploaded = raw(&app, "PUT", "/api/v1/attachments/a1", &token, b"hello").await;
    assert_eq!(uploaded.status, StatusCode::OK);
    assert_eq!(
        json_body(&uploaded),
        json!({ "data": { "id": "a1", "size": 5, "sha256": HELLO_SHA } })
    );

    let file = raw(&app, "GET", "/api/v1/attachments/a1", &token, b"").await;
    assert_eq!(file.status, StatusCode::OK);
    assert_eq!(file.bytes, b"hello");
    assert_eq!(file.headers["content-type"], "text/plain");
    assert_eq!(file.headers["content-length"], "5");
    assert_eq!(file.headers["x-content-type-options"], "nosniff");
    assert_eq!(
        file.headers["content-disposition"],
        "attachment; filename=\"Gr__e _x_.txt\"; filename*=UTF-8''Gr%C3%BC%C3%9Fe%20%22x%22.txt"
    );
    assert!(
        file.headers["content-security-policy"]
            .to_str()
            .expect("ascii")
            .contains("sandbox")
    );

    let deleted = raw(&app, "DELETE", "/api/v1/attachments/a1", &token, b"").await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT);
    let gone = raw(&app, "GET", "/api/v1/attachments/a1", &token, b"").await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_session_that_ends_during_the_upload_stores_nothing() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    push(&app, &token, record("a1", "a.txt", "text/plain")).await;
    let (held, ended) = (app.clone(), token.clone());
    let first = once(async { Ok::<_, Infallible>("hel") });
    let rest = once(async move {
        let response = call(&held, "POST", "/api/auth/logout", Some(&ended), None).await;
        assert!(response.status.is_success(), "{}", response.body);
        Ok("lo")
    });
    let request = Request::put("/api/v1/attachments/a1")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::from_stream(first.chain(rest)))
        .expect("request");
    let response = app.clone().oneshot(request).await.expect("infallible");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let again = sign_in(&app, "alice", PASSWORD).await;
    let token = again.body["data"]["token"].as_str().expect("token");
    let file = raw(&app, "GET", "/api/v1/attachments/a1", token, b"").await;
    assert_eq!(file.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn never_serves_markup_as_markup() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    for (id, mime_type) in [
        ("h", "text/html"),
        ("s", "image/svg+xml"),
        ("x", "application/xhtml+xml"),
    ] {
        push(&app, &token, record(id, "page.html", mime_type)).await;
        let uri = format!("/api/v1/attachments/{id}");
        raw(&app, "PUT", &uri, &token, b"hello").await;
        let file = raw(&app, "GET", &uri, &token, b"").await;
        assert_eq!(
            file.headers["content-type"], "application/octet-stream",
            "{mime_type}"
        );
        assert!(
            file.headers["content-disposition"]
                .to_str()
                .expect("ascii")
                .starts_with("attachment;")
        );
    }
}

#[tokio::test]
async fn keeps_files_to_their_owner() {
    let app = app().await;
    let alice = sign_up(&app, "alice").await;
    let bob = sign_up(&app, "bob").await;
    push(&app, &alice, record("a1", "a.txt", "text/plain")).await;
    let refused = raw(&app, "PUT", "/api/v1/attachments/a1", &bob, b"hello").await;
    assert_eq!(refused.status, StatusCode::NOT_FOUND);
    raw(&app, "PUT", "/api/v1/attachments/a1", &alice, b"hello").await;
    let read = raw(&app, "GET", "/api/v1/attachments/a1", &bob, b"").await;
    assert_eq!(read.status, StatusCode::NOT_FOUND);
    let delete = raw(&app, "DELETE", "/api/v1/attachments/a1", &bob, b"").await;
    assert_eq!(delete.status, StatusCode::NOT_FOUND);
    let still = raw(&app, "GET", "/api/v1/attachments/a1", &alice, b"").await;
    assert_eq!(still.status, StatusCode::OK);
}

#[tokio::test]
async fn path_ids_never_reach_the_disk() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let response = raw(
        &app,
        "GET",
        "/api/v1/attachments/..%2F..%2Fetc%2Fpasswd",
        &token,
        b"",
    )
    .await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn refuses_mismatched_and_unsynced_files() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let unsynced = raw(&app, "PUT", "/api/v1/attachments/a1", &token, b"hello").await;
    assert_eq!(unsynced.status, StatusCode::NOT_FOUND);
    push(&app, &token, record("a1", "a.txt", "text/plain")).await;
    let wrong = raw(&app, "PUT", "/api/v1/attachments/a1", &token, b"jello").await;
    assert_eq!(wrong.status, StatusCode::BAD_REQUEST);
    assert_eq!(json_body(&wrong)["code"], "CHECKSUM_MISMATCH");
}

#[tokio::test]
async fn answers_quota_and_size_limits() {
    // The test app allows 64 bytes per user.
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    let big: &'static [u8] = &[b'x'; 40];
    // SHA-256 of 40 times `x`.
    let sha = "bd913ff68243d41b9611b2690dfbf2b0f6e42ea14536a98232af60e9f64ffdaa";
    for id in ["b1", "b2"] {
        let change = json!({
            "kind": "attachments", "id": id,
            "data": {
                "id": id, "taskId": "t1", "name": "b.bin", "mimeType": "application/octet-stream",
                "size": 40, "sha256": sha,
                "createdAt": 1, "updatedAt": 1
            },
            "updatedAt": 1, "base": null,
        });
        push(&app, &token, change).await;
    }
    let first = raw(&app, "PUT", "/api/v1/attachments/b1", &token, big).await;
    assert_eq!(first.status, StatusCode::OK);
    let request = Request::put("/api/v1/attachments/b2")
        .header("authorization", format!("Bearer {token}"))
        .body(unread())
        .unwrap();
    let full = app.clone().oneshot(request).await.unwrap();
    assert_eq!(full.status(), StatusCode::INSUFFICIENT_STORAGE);
    let bytes = full.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["code"],
        "QUOTA_EXCEEDED"
    );

    let request = Request::builder()
        .method("PUT")
        .uri("/api/v1/attachments/b2")
        .header("authorization", format!("Bearer {token}"))
        .header("content-length", (max_upload() + 1).to_string())
        .body(Body::empty())
        .expect("request");
    let response = app.clone().oneshot(request).await.expect("infallible");
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn an_interrupted_upload_can_be_retried() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    push(&app, &token, record("a1", "note.txt", "text/plain")).await;
    let uri = "/api/v1/attachments/a1";
    let body = futures_util::stream::iter([
        Ok("hel"),
        Err(std::io::Error::from(std::io::ErrorKind::ConnectionReset)),
    ]);
    let request = Request::put(uri)
        .header("authorization", format!("Bearer {token}"))
        .body(Body::from_stream(body))
        .expect("request");
    let response = app.clone().oneshot(request).await.expect("infallible");
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        raw(&app, "GET", uri, &token, b"").await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        raw(&app, "PUT", uri, &token, b"hello").await.status,
        StatusCode::OK
    );
    assert_eq!(raw(&app, "GET", uri, &token, b"").await.bytes, b"hello");
}

#[tokio::test]
async fn preflight_refuses_a_missing_record_or_wrong_length_without_reading() {
    let app = app().await;
    let token = sign_up(&app, "alice").await;
    push(&app, &token, record("a1", "note.txt", "text/plain")).await;
    for (id, expected) in [
        ("missing", StatusCode::NOT_FOUND),
        ("a1", StatusCode::BAD_REQUEST),
    ] {
        let request = Request::put(format!("/api/v1/attachments/{id}"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-length", "4")
            .body(unread())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected);
    }
}

#[tokio::test]
async fn pending_upload_leaves_other_accounts_free_and_cancellation_allows_retry() {
    let app = app().await;
    let alice = sign_up(&app, "alice").await;
    let bob = sign_up(&app, "bob").await;
    let uri = "/api/v1/attachments/a1";
    for token in [&alice, &bob] {
        push(&app, token, record("a1", "note.txt", "text/plain")).await;
    }
    let (started, ready) = tokio::sync::oneshot::channel();
    let first = once(async move {
        started.send(()).unwrap();
        Ok::<_, Infallible>("hel")
    });
    let request = Request::put(uri)
        .header("authorization", format!("Bearer {alice}"))
        .body(Body::from_stream(
            first.chain(futures_util::stream::pending()),
        ))
        .unwrap();
    let mut pending = Box::pin(app.clone().oneshot(request));
    tokio::select! {
        result = &mut pending => panic!("unexpected completion: {result:?}"),
        result = ready => result.unwrap(),
    }
    assert_eq!(
        raw(&app, "PUT", uri, &alice, b"hello").await.status,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        raw(&app, "PUT", uri, &bob, b"hello").await.status,
        StatusCode::OK
    );
    drop(pending);
    assert_eq!(
        raw(&app, "PUT", uri, &alice, b"hello").await.status,
        StatusCode::OK
    );
}
