//! Passkey sign-in (rsauth ADR-015, `docs/sync.md`) through the mounted rsauth routes: the
//! setup lists the method and the usernameless ceremony starts while `passkey` is in
//! `AUTH_METHODS`, and neither exists while it is off.

use axum::http::StatusCode;
use rsauth::base64url::encode;
use serde_json::json;

use crate::helpers::testing::{call, get, passkey_app};

#[tokio::test]
async fn starts_a_usernameless_ceremony_while_on() {
    let app = passkey_app(true).await;
    let setup = get(app.clone(), "/api/auth/setup").await;
    assert_eq!(setup.status, StatusCode::OK, "{}", setup.body);
    let methods = setup.body["data"]["methods"].as_array().expect("methods");
    assert!(methods.contains(&json!("passkey")), "{}", setup.body);

    let begun = call(
        &app,
        "POST",
        "/api/auth/passkey/begin",
        None,
        Some(json!({})),
    )
    .await;
    assert_eq!(begun.status, StatusCode::OK, "{}", begun.body);
    let data = &begun.body["data"];
    assert!(
        data["token"]
            .as_str()
            .is_some_and(|token| !token.is_empty())
    );
    assert_eq!(data["options"]["rpId"], "example.com");
    assert_eq!(data["options"]["userVerification"], "required");
    assert_eq!(data["options"]["allowCredentials"], json!([]));

    // Well formed, from no ceremony: refused as every failure is, without naming why.
    let body = json!({
        "token": "not-a-ceremony",
        "credential": {
            "id": "AA",
            "rawId": "AA",
            "type": "public-key",
            "response": {
                "clientDataJSON": "AA",
                "authenticatorData": encode(&[0; 37]),
                "signature": "AA",
            },
            "clientExtensionResults": {},
        },
    });
    let refused = call(&app, "POST", "/api/auth/passkey/finish", None, Some(body)).await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{}", refused.body);
    assert_eq!(refused.body["code"], "PASSKEY_REJECTED");
}

#[tokio::test]
async fn has_no_passkey_routes_while_off() {
    let app = passkey_app(false).await;
    let setup = get(app.clone(), "/api/auth/setup").await;
    let methods = setup.body["data"]["methods"].as_array().expect("methods");
    assert!(!methods.contains(&json!("passkey")), "{}", setup.body);
    let begun = call(
        &app,
        "POST",
        "/api/auth/passkey/begin",
        None,
        Some(json!({})),
    )
    .await;
    assert_eq!(begun.status, StatusCode::NOT_FOUND, "{}", begun.body);
}
