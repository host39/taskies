//! Password sign-in over OPAQUE (rsauth ADR-011, `docs/sync.md`) through the mounted rsauth
//! routes: the classic routes that took a password are gone, the fakes' stand-in messages sign
//! in, and rsauth's real OPAQUE client (the one the web app binds as WebAssembly) registers and
//! signs in against the real server.

use axum::http::StatusCode;
use rsauth::opaque::ClientError;
use serde_json::json;

use crate::helpers::testing::{
    PASSWORD, app, call, opaque_app, opaque_login_start, opaque_proof, opaque_sign_up, sign_in,
    sign_up,
};

#[tokio::test]
async fn classic_password_routes_are_gone() {
    let app = app().await;
    let body = json!({ "username": "alice", "password": PASSWORD });
    for path in [
        "/api/auth/login",
        "/api/auth/register",
        "/api/auth/password",
    ] {
        let response = call(&app, "POST", path, None, Some(body.clone())).await;
        assert_eq!(response.status, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn signs_in_with_the_password_only() {
    let app = app().await;
    sign_up(&app, "alice").await;

    let response = sign_in(&app, "alice", PASSWORD).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    let token = response.body["data"]["token"].as_str().expect("token");
    let status = call(&app, "GET", "/api/v1/sync/status", Some(token), None).await;
    assert_eq!(status.status, StatusCode::OK, "{}", status.body);

    let wrong = sign_in(&app, "alice", "not the password at all").await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED, "{}", wrong.body);
    assert_eq!(wrong.body["code"], "INVALID_CREDENTIALS");
}

#[tokio::test]
async fn the_real_client_registers_and_signs_in() {
    let app = opaque_app().await;
    opaque_sign_up(&app, "alice", PASSWORD).await;

    let body = opaque_proof(&app, "alice", PASSWORD).await;
    let finished = call(
        &app,
        "POST",
        "/api/auth/opaque/login/finish",
        None,
        Some(body),
    )
    .await;
    assert_eq!(finished.status, StatusCode::OK, "{}", finished.body);
    assert!(finished.body["data"]["token"].is_string());

    // A wrong password, or an unknown user, fails on the client: nothing proves it.
    let (login, _, response) = opaque_login_start(&app, "alice", "not the password at all").await;
    let refused = login.finish("not the password at all", &response);
    assert!(matches!(refused, Err(ClientError::Rejected)));
    let (login, _, response) = opaque_login_start(&app, "nobody", PASSWORD).await;
    assert!(matches!(
        login.finish(PASSWORD, &response),
        Err(ClientError::Rejected)
    ));
}
