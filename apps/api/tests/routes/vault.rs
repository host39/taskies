//! The sign-in password as a vault slot (rsauth ADR-016, `docs/e2ee.md`, "Password Slot") through
//! the mounted rsauth routes, with rsauth's real OPAQUE client (the one the web app binds as
//! WebAssembly): the export key of a sign-in unlocks, a password change makes the slot stale
//! until the client wraps it again with the new export key, and a vault of password slots only is
//! refused.

use axum::Router;
use axum::http::StatusCode;
use rsauth::base64url::{decode, encode};
use rsauth::bind_to_server;
use rsauth::opaque::{Login, Registration};
use rsauth::vault::{Change, Header, Keys, RecoveryKey, VaultError, new_id, unlock};
use serde_json::{Value, json};

use crate::helpers::testing::{
    PASSWORD, PUBLIC_URL, TestResponse, call, opaque_app, opaque_sign_up,
};

const NEW_PASSWORD: &str = "a new and longer password";

/// Deterministic bytes; the slots only need distinct ones.
fn source() -> impl FnMut(&mut [u8]) {
    let mut counter = 0u8;
    move |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(17);
            *byte = counter;
        }
    }
}

fn bytes(value: &Value) -> Vec<u8> {
    value.as_str().and_then(decode).expect("base64url")
}

/// Signs in with rsauth's OPAQUE client: the session token and the sign-in's export key.
async fn login(app: &Router, password: &str) -> (String, Vec<u8>) {
    let (login, request) = Login::start(password).expect("starts");
    let body = json!({ "username": "alice", "credentialRequest": encode(&request) });
    let started = call(
        app,
        "POST",
        "/api/auth/opaque/login/start",
        None,
        Some(body),
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let logged = login
        .finish(
            password,
            &bytes(&started.body["data"]["credentialResponse"]),
        )
        .expect("proves");
    let body = json!({
        "login": started.body["data"]["login"],
        "credentialFinalization": encode(&logged.finalization),
        "serverProof": bind_to_server(PUBLIC_URL, &encode(&logged.session_key)).expect("valid server origin"),
    });
    let finished = call(
        app,
        "POST",
        "/api/auth/opaque/login/finish",
        None,
        Some(body),
    )
    .await;
    assert_eq!(finished.status, StatusCode::OK, "{}", finished.body);
    let token = finished.body["data"]["token"].as_str().expect("token");
    (token.to_owned(), logged.export_key.to_vec())
}

/// Changes the password over OPAQUE as the web app does: returns the new export key.
async fn change(app: &Router, token: &str) -> Vec<u8> {
    let (login, credential) = Login::start(PASSWORD).expect("starts");
    let (registration, request) = Registration::start(NEW_PASSWORD, 15).expect("starts");
    let body = json!({
        "credentialRequest": encode(&credential),
        "registrationRequest": encode(&request),
    });
    let started = call(
        app,
        "POST",
        "/api/auth/opaque/password/start",
        Some(token),
        Some(body),
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let data = &started.body["data"];
    let proved = login
        .finish(PASSWORD, &bytes(&data["credentialResponse"]))
        .expect("proves");
    let registered = registration
        .finish(NEW_PASSWORD, &bytes(&data["registrationResponse"]))
        .expect("registers");
    let body = json!({
        "change": data["change"],
        "credentialFinalization": encode(&proved.finalization),
        "serverProof": bind_to_server(PUBLIC_URL, &encode(&proved.session_key)).expect("valid server origin"),
        "registrationRecord": encode(&registered.upload),
    });
    let finished = call(
        app,
        "POST",
        "/api/auth/opaque/password/finish",
        Some(token),
        Some(body),
    )
    .await;
    assert_eq!(finished.status, StatusCode::OK, "{}", finished.body);
    registered.export_key.to_vec()
}

async fn vault(app: &Router, token: &str) -> (Header, Value) {
    let response = call(app, "GET", "/api/auth/vault", Some(token), None).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    let data = response.body["data"].clone();
    (serde_json::from_value(data.clone()).expect("header"), data)
}

/// The server's `stale` hint of the password slot.
fn stale(data: &Value) -> bool {
    let slots = data["slots"].as_array().expect("slots");
    let slot = slots
        .iter()
        .find(|slot| slot["kind"] == "password")
        .expect("password slot");
    slot["stale"].as_bool().expect("stale")
}

async fn patch(app: &Router, token: &str, change: &Change) -> TestResponse {
    let body = serde_json::to_value(change).expect("json");
    call(app, "PATCH", "/api/auth/vault", Some(token), Some(body)).await
}

#[tokio::test]
async fn the_password_unlocks_and_a_change_rewraps_it() {
    let app = opaque_app().await;
    opaque_sign_up(&app, "alice", PASSWORD).await;
    let (token, export_key) = login(&app, PASSWORD).await;

    // A vault with a recovery key and the password, made from the sign-in's export key.
    let mut random = source();
    let keys = Keys::generate(&mut random);
    let recovery = RecoveryKey::generate(&mut random);
    let ids = [new_id(&mut random), new_id(&mut random)];
    let slots = vec![
        keys.recovery(&mut random, &ids[0], "Recovery key", &recovery)
            .expect("recovery slot"),
        keys.password(&mut random, &ids[1], "Password", &export_key)
            .expect("password slot"),
    ];
    let identity = crate::helpers::testing::vault_identity(&app, &token, &mut random).await;
    let request = keys
        .create(&mut random, &identity, slots, None, 1)
        .expect("vault");
    let body = serde_json::to_value(request).expect("json");
    let created = call(&app, "POST", "/api/auth/vault", Some(&token), Some(body)).await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);

    // Another sign-in gives the same export key, which opens the slot without a prompt.
    let (token, again) = login(&app, PASSWORD).await;
    assert_eq!(again, export_key);
    let (header, data) = vault(&app, &token).await;
    assert!(!stale(&data));
    let slot = header.password().expect("password slot").clone();
    let opened = unlock(
        &header,
        &slot.id,
        &rsauth::vault::Secret::Password(&again),
        Some(1),
    )
    .expect("unlocks");
    assert_eq!(opened.export(), keys.export());

    // A new password: the slot reads stale and does not open with the new export key.
    let new_key = change(&app, &token).await;
    let (header, data) = vault(&app, &token).await;
    assert!(stale(&data));
    let refused = unlock(
        &header,
        &slot.id,
        &rsauth::vault::Secret::Password(&new_key),
        Some(header.epoch),
    );
    assert!(matches!(refused, Err(VaultError::StalePassword)));

    // The client wraps it again in place with the new export key, right after the change.
    let rewrap = keys
        .password(&mut random, &slot.id, &slot.label, &new_key)
        .expect("password slot");
    let (body, _) = keys
        .change(&header, Some(header.epoch))
        .replace(rewrap)
        .finish()
        .expect("change");
    let response = patch(&app, &token, &body).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    let (token, signed) = login(&app, NEW_PASSWORD).await;
    let (header, data) = vault(&app, &token).await;
    assert!(!stale(&data));
    let opened = unlock(
        &header,
        &slot.id,
        &rsauth::vault::Secret::Password(&signed),
        Some(header.epoch),
    )
    .expect("unlocks with the new password");
    assert_eq!(opened.export(), keys.export());
}

#[tokio::test]
async fn a_password_slot_is_never_the_only_slot() {
    let app = opaque_app().await;
    opaque_sign_up(&app, "alice", PASSWORD).await;
    let (token, export_key) = login(&app, PASSWORD).await;
    let mut random = source();
    let keys = Keys::generate(&mut random);
    let ids = [new_id(&mut random), new_id(&mut random)];
    let password = keys
        .password(&mut random, &ids[0], "Password", &export_key)
        .expect("password slot");

    // The client refuses to make such a vault.
    let identity = crate::helpers::testing::vault_identity(&app, &token, &mut random).await;
    let alone = keys.create(&mut random, &identity, vec![password.clone()], None, 1);
    assert!(matches!(alone, Err(VaultError::Invalid(message)) if message.contains("only slot")));

    // So does the server, when a change would leave the password alone.
    let recovery = RecoveryKey::generate(&mut random);
    let other = keys
        .recovery(&mut random, &ids[1], "Recovery key", &recovery)
        .expect("recovery slot");
    let body = keys
        .create(
            &mut random,
            &identity,
            vec![other.clone(), password.clone()],
            None,
            1,
        )
        .expect("vault");
    let created = call(
        &app,
        "POST",
        "/api/auth/vault",
        Some(&token),
        Some(serde_json::to_value(&body).expect("json")),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    let (header, _) = vault(&app, &token).await;
    let left = vec![password];
    let forced = Change {
        epoch: header.epoch,
        proof: keys.proof(),
        seal: keys
            .seal(header.epoch + 1, &header.verifier, &left)
            .expect("seal"),
        add: Vec::new(),
        replace: Vec::new(),
        remove: vec![other.id],
        server_key: None,
    };
    let response = patch(&app, &token, &forced).await;
    assert_eq!(
        response.status,
        StatusCode::BAD_REQUEST,
        "{}",
        response.body
    );
    assert_eq!(response.body["code"], "VALIDATION_ERROR");
    assert_eq!(response.body["field"], "slots");
    assert_eq!(
        response.body["error"],
        "A password slot cannot be the only slot: add a recovery key or another slot."
    );
}
