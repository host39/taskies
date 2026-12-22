//! Forward-auth sign-in (rsauth ADR-021, `docs/env.md`) through the mounted rsauth routes: the
//! user a reverse proxy asserts counts only on the session route and only from the proxy's own
//! connection, so a client cannot name itself.

use std::net::SocketAddr;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use serde_json::json;

use crate::helpers::testing::{SETUP, TestResponse, call, forward_app, get, send, sign_up};

const PROXY: &str = "172.18.0.2";
const CLIENT: &str = "203.0.113.7";

/// `POST /api/auth/forward/session` from the connection's peer `peer`.
async fn exchange(app: &Router, peer: &str, headers: &[(&str, &str)]) -> TestResponse {
    let mut request = Request::builder()
        .method("POST")
        .uri("/api/auth/forward/session")
        .extension(ConnectInfo(SocketAddr::new(
            peer.parse().expect("address"),
            40_000,
        )));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    send(app.clone(), request.body(Body::empty()).expect("request")).await
}

#[tokio::test]
async fn signs_in_the_user_the_proxy_asserts() {
    let app = forward_app(PROXY, true).await;
    let setup = get(app.clone(), "/api/auth/setup").await;
    assert_eq!(
        setup.body["data"]["methods"],
        json!(["password", "forward"])
    );
    let signed = exchange(
        &app,
        PROXY,
        &[("remote-user", "jane"), ("remote-name", "Jane Doe")],
    )
    .await;
    assert_eq!(signed.status, StatusCode::OK, "{}", signed.body);
    assert_eq!(signed.body["data"]["user"]["displayName"], "Jane Doe");
    let token = signed.body["data"]["token"].as_str().expect("token");

    // A new account waits for approval; the setup token makes the first one the administrator.
    let status = |token: String| {
        let app = app.clone();
        async move { call(&app, "GET", "/api/v1/sync/status", Some(&token), None).await }
    };
    let pending = status(token.to_owned()).await;
    assert_eq!(pending.status, StatusCode::FORBIDDEN, "{}", pending.body);
    let body = json!({ "setupToken": SETUP });
    let first = call(
        &app,
        "POST",
        "/api/auth/forward/setup",
        Some(token),
        Some(body),
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.body);
    let active = status(token.to_owned()).await;
    assert_eq!(active.status, StatusCode::OK, "{}", active.body);
}

#[tokio::test]
async fn refuses_identity_headers_a_client_wrote() {
    let app = forward_app(PROXY, true).await;
    let cases: [(&str, &[(&str, &str)]); 6] = [
        (CLIENT, &[("remote-user", "admin")]),
        // Naming the proxy, straight and through one trusted only for client addresses.
        (
            CLIENT,
            &[("x-forwarded-for", PROXY), ("remote-user", "admin")],
        ),
        (
            "10.0.0.9",
            &[("x-forwarded-for", PROXY), ("remote-user", "admin")],
        ),
        // From the proxy without exactly one user.
        (PROXY, &[]),
        (PROXY, &[("remote-user", "admin"), ("remote-user", "jane")]),
        (PROXY, &[("remote-user", "jane,admin")]),
    ];
    for (peer, headers) in cases {
        let refused = exchange(&app, peer, headers).await;
        assert_eq!(
            refused.status,
            StatusCode::UNAUTHORIZED,
            "{peer} {headers:?} {}",
            refused.body
        );
    }

    // The headers mean nothing on the data routes, whoever sends them.
    let request = Request::builder()
        .uri("/api/v1/sync/status")
        .extension(ConnectInfo(SocketAddr::new(
            PROXY.parse().expect("address"),
            40_000,
        )))
        .header("remote-user", "admin")
        .body(Body::empty())
        .expect("request");
    let refused = send(app, request).await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn has_no_forward_routes_while_off() {
    let app = forward_app(PROXY, false).await;
    sign_up(&app, "ada").await;
    let missing = exchange(&app, PROXY, &[("remote-user", "ada")]).await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND, "{}", missing.body);
}
