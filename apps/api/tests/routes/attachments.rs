use std::convert::Infallible;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use futures_util::StreamExt;
use futures_util::stream::once;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use taskies_core::max_upload;
use taskies_core::testing::e2ee::{envelope, file as sealed_bytes};
use tower::ServiceExt;

use crate::helpers::testing::{PASSWORD, app, app_with, call, config, sign_in, sign_up_with_vault};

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
        "data": envelope("attachments", id, &json!({
            "id": id, "taskId": "t1", "name": name, "mimeType": mime_type,
            "size": 5, "sha256": HELLO_SHA, "createdAt": 1, "updatedAt": 1
        })),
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

async fn raw(app: &Router, method: &str, uri: &str, token: &str, body: &[u8]) -> Raw {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/octet-stream")
        .body(Body::from(body.to_vec()))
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
    let token = sign_up_with_vault(&app, "alice").await;
    push(&app, &token, record("a1", "Grüße \"x\".txt", "text/plain")).await;

    let bytes = sealed_bytes("a1", b"hello");
    let uploaded = raw(&app, "PUT", "/api/v1/attachments/a1", &token, &bytes).await;
    assert_eq!(uploaded.status, StatusCode::OK);
    let uploaded = json_body(&uploaded);
    assert_eq!(uploaded["data"]["id"], "a1");
    assert_eq!(uploaded["data"]["size"], bytes.len());
    let digest = uploaded["data"]["sha256"].as_str().expect("checksum");
    assert_eq!(digest.len(), 64);
    assert_ne!(digest, HELLO_SHA);

    let file = raw(&app, "GET", "/api/v1/attachments/a1", &token, b"").await;
    assert_eq!(file.status, StatusCode::OK);
    assert_eq!(file.bytes, bytes);
    assert_eq!(file.headers["cache-control"], "no-store");
    assert_eq!(file.headers["content-type"], "application/octet-stream");
    assert_eq!(
        file.headers["content-length"].to_str().unwrap(),
        bytes.len().to_string()
    );
    assert_eq!(file.headers["x-content-type-options"], "nosniff");
    assert_eq!(
        file.headers["content-disposition"],
        "attachment; filename=\"a1.bin\"; filename*=UTF-8''a1.bin"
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
    let token = sign_up_with_vault(&app, "alice").await;
    push(&app, &token, record("a1", "a.txt", "text/plain")).await;
    let (held, ended) = (app.clone(), token.clone());
    let mut start = sealed_bytes("a1", b"hello");
    let end = start.split_off(start.len() / 2);
    let first = once(async move { Ok::<_, Infallible>(start) });
    let rest = once(async move {
        let response = call(&held, "POST", "/api/auth/logout", Some(&ended), None).await;
        assert!(response.status.is_success(), "{}", response.body);
        Ok(end)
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
    let mut settings = config();
    settings.attachments.quota = 3 * taskies_crypto::sealed_size(5);
    let app = app_with(settings).await;
    let token = sign_up_with_vault(&app, "alice").await;
    for (id, mime_type) in [
        ("h", "text/html"),
        ("s", "image/svg+xml"),
        ("x", "application/xhtml+xml"),
    ] {
        push(&app, &token, record(id, "page.html", mime_type)).await;
        let uri = format!("/api/v1/attachments/{id}");
        let bytes = sealed_bytes(id, b"hello");
        assert_eq!(
            raw(&app, "PUT", &uri, &token, &bytes).await.status,
            StatusCode::OK
        );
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
    let alice = sign_up_with_vault(&app, "alice").await;
    let bob = sign_up_with_vault(&app, "bob").await;
    push(&app, &alice, record("a1", "a.txt", "text/plain")).await;
    let bytes = sealed_bytes("a1", b"hello");
    let refused = raw(&app, "PUT", "/api/v1/attachments/a1", &bob, &bytes).await;
    assert_eq!(refused.status, StatusCode::NOT_FOUND);
    assert_eq!(
        raw(&app, "PUT", "/api/v1/attachments/a1", &alice, &bytes)
            .await
            .status,
        StatusCode::OK
    );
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
    let token = sign_up_with_vault(&app, "alice").await;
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
    let token = sign_up_with_vault(&app, "alice").await;
    let unsynced = raw(&app, "PUT", "/api/v1/attachments/a1", &token, b"hello").await;
    assert_eq!(unsynced.status, StatusCode::NOT_FOUND);
    push(&app, &token, record("a1", "a.txt", "text/plain")).await;
    let wrong = raw(&app, "PUT", "/api/v1/attachments/a1", &token, b"jello").await;
    assert_eq!(wrong.status, StatusCode::BAD_REQUEST);
    assert_eq!(json_body(&wrong)["code"], "CHECKSUM_MISMATCH");

    // The upload checksum covers the ciphertext, even when the metadata describes the original file.
    let uri = "/api/v1/attachments/a1";
    let request = Request::put(uri)
        .header("authorization", format!("Bearer {token}"))
        .header(taskies_contracts::CHECKSUM_HEADER, HELLO_SHA)
        .body(Body::from(sealed_bytes("a1", b"hello")))
        .expect("request");
    let refused = crate::helpers::testing::send(app.clone(), request).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert_eq!(refused.body["code"], "CHECKSUM_MISMATCH");
    assert_eq!(
        raw(&app, "GET", uri, &token, b"").await.status,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn answers_quota_and_size_limits() {
    // The test app allows 64 bytes per user.
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
    for id in ["b1", "b2"] {
        push(
            &app,
            &token,
            record(id, "b.bin", "application/octet-stream"),
        )
        .await;
    }
    let first = raw(
        &app,
        "PUT",
        "/api/v1/attachments/b1",
        &token,
        &sealed_bytes("b1", b"hello"),
    )
    .await;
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
    let token = sign_up_with_vault(&app, "alice").await;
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
    let bytes = sealed_bytes("a1", b"hello");
    assert_eq!(
        raw(&app, "PUT", uri, &token, &bytes).await.status,
        StatusCode::OK
    );
    assert_eq!(raw(&app, "GET", uri, &token, b"").await.bytes, bytes);
}

#[tokio::test]
async fn preflight_refuses_a_missing_record_or_wrong_length_without_reading() {
    let app = app().await;
    let token = sign_up_with_vault(&app, "alice").await;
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
    let alice = sign_up_with_vault(&app, "alice").await;
    let bob = sign_up_with_vault(&app, "bob").await;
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
        raw(&app, "PUT", uri, &alice, &sealed_bytes("a1", b"hello"))
            .await
            .status,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        raw(&app, "PUT", uri, &bob, &sealed_bytes("a1", b"hello"))
            .await
            .status,
        StatusCode::OK
    );
    drop(pending);
    assert_eq!(
        raw(&app, "PUT", uri, &alice, &sealed_bytes("a1", b"hello"))
            .await
            .status,
        StatusCode::OK
    );
}
