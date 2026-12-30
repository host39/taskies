//! A rotation of the OPAQUE server setup (rsauth ADR-017, `docs/env.md`, "Rotate the Setup")
//! through the mounted rsauth routes, with rsauth's real OPAQUE client (the one the web app binds
//! as WebAssembly): a sign-in under the previous setup answers with a rekey grant, the client
//! registers the same password under the current setup, and wraps the vault's password slot
//! again from the sign-in's export key to the rekey's.

use axum::Router;
use axum::http::StatusCode;
use rsauth::base64url::{decode, encode};
use rsauth::bind_to_server;
use rsauth::opaque::{Login, Registration, generate_setup};
use rsauth::testing::Fakes;
use rsauth::vault::{Header, Keys, RecoveryKey, Secret, new_id, unlock};
use serde_json::{Value, json};

use crate::helpers::testing::{PASSWORD, PUBLIC_URL, call, opaque_app_on, opaque_sign_up};

/// Deterministic bytes; the slots only need distinct ones.
fn source() -> impl FnMut(&mut [u8]) {
    let mut counter = 0u8;
    move |bytes: &mut [u8]| {
        for byte in bytes {
            counter = counter.wrapping_add(29);
            *byte = counter;
        }
    }
}

fn bytes(value: &Value) -> Vec<u8> {
    value.as_str().and_then(decode).expect("base64url")
}

/// A signed-in session: its token, the rekey grant of the finish (if any), and the export key.
struct Signed {
    token: String,
    rekey: Option<String>,
    export_key: Vec<u8>,
}

/// Signs `alice` in with rsauth's OPAQUE client.
async fn login(app: &Router) -> Signed {
    let (login, request) = Login::start(PASSWORD).expect("starts");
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
            PASSWORD,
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
    let data = &finished.body["data"];
    Signed {
        token: data["token"].as_str().expect("token").to_owned(),
        rekey: data["rekey"].as_str().map(str::to_owned),
        export_key: logged.export_key.to_vec(),
    }
}

/// Starts the rekey with `grant`; the client state and the start's answer.
async fn rekey_start(app: &Router, token: &str, grant: &str) -> (Registration, Value) {
    let (registration, request) = Registration::again(PASSWORD).expect("starts");
    let body = json!({ "rekey": grant, "registrationRequest": encode(&request) });
    let started = call(
        app,
        "POST",
        "/api/auth/opaque/rekey/start",
        Some(token),
        Some(body),
    )
    .await;
    (registration, started.body)
}

/// Registers the same password under the current setup, as the web app does right after the
/// sign-in: returns the new record's export key.
async fn rekey(app: &Router, token: &str, grant: &str) -> Vec<u8> {
    let (registration, started) = rekey_start(app, token, grant).await;
    let data = &started["data"];
    let registered = registration
        .finish(PASSWORD, &bytes(&data["registrationResponse"]))
        .expect("registers");
    let body = json!({
        "registration": data["registration"],
        "registrationRecord": encode(&registered.upload),
    });
    let finished = call(
        app,
        "POST",
        "/api/auth/opaque/rekey/finish",
        Some(token),
        Some(body),
    )
    .await;
    assert_eq!(finished.status, StatusCode::NO_CONTENT, "{}", finished.body);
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

/// Gives alice a vault with a recovery key and her password, from the sign-in's export key.
async fn encrypt(app: &Router, signed: &Signed) -> Keys {
    let mut random = source();
    let keys = Keys::generate(&mut random);
    let recovery = RecoveryKey::generate(&mut random);
    let ids = [new_id(&mut random), new_id(&mut random)];
    let slots = vec![
        keys.recovery(&mut random, &ids[0], "Recovery key", &recovery)
            .expect("recovery slot"),
        keys.password(&mut random, &ids[1], "Password", &signed.export_key)
            .expect("password slot"),
    ];
    let identity = crate::helpers::testing::vault_identity(app, &signed.token, &mut random).await;
    let vault = keys
        .create(&mut random, &identity, slots, None, 1)
        .expect("vault");
    let body = serde_json::to_value(vault).expect("json");
    let created = call(
        app,
        "POST",
        "/api/auth/vault",
        Some(&signed.token),
        Some(body),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.body);
    keys
}

#[tokio::test]
async fn a_rotation_moves_the_record_and_the_password_slot() {
    let fakes = Fakes::new();
    let (old, new) = (generate_setup(), generate_setup());
    let before = opaque_app_on(&fakes, &old, None).await;
    opaque_sign_up(&before, "alice", PASSWORD).await;
    let first = login(&before).await;
    assert_eq!(first.rekey, None, "a record under the current setup stays");
    let keys = encrypt(&before, &first).await;

    // The operator rotates: the old setup still answers alice's record, with the same export
    // key, and the finish carries a rekey grant. The password slot is not stale yet.
    let rotated = opaque_app_on(&fakes, &new, Some(&old)).await;
    let signed = login(&rotated).await;
    assert_eq!(signed.export_key, first.export_key);
    let grant = signed.rekey.clone().expect("rekey grant");
    let (_, data) = vault(&rotated, &signed.token).await;
    assert!(!stale(&data));

    // The same password under the current setup: a new export key, and the slot reads stale.
    let next = rekey(&rotated, &signed.token, &grant).await;
    assert_ne!(next, signed.export_key);
    let (header, data) = vault(&rotated, &signed.token).await;
    assert!(stale(&data));

    // The grant works once.
    let (_, again) = rekey_start(&rotated, &signed.token, &grant).await;
    assert_eq!(again["code"], "VALIDATION_ERROR", "{again}");

    // The sign-in's export key still opens the slot; the client wraps it again in place with the
    // rekey's, in one PATCH with the proof.
    let slot = header.password().expect("password slot").clone();
    let opened = unlock(
        &header,
        &slot.id,
        &Secret::Password(&signed.export_key),
        Some(header.epoch),
    )
    .expect("unlocks with the sign-in's export key");
    assert_eq!(opened.export(), keys.export());
    let mut random = source();
    let rewrap = opened
        .password(&mut random, &slot.id, &slot.label, &next)
        .expect("password slot");
    let (change, _) = opened
        .change(&header, Some(header.epoch))
        .replace(rewrap)
        .finish()
        .expect("change");
    let body = serde_json::to_value(&change).expect("json");
    let patched = call(
        &rotated,
        "PATCH",
        "/api/auth/vault",
        Some(&signed.token),
        Some(body),
    )
    .await;
    assert_eq!(patched.status, StatusCode::OK, "{}", patched.body);

    // The next sign-in needs no rekey, gives the new export key, and that opens the slot.
    let moved = login(&rotated).await;
    assert_eq!(moved.rekey, None);
    assert_eq!(moved.export_key, next);
    let (header, data) = vault(&rotated, &moved.token).await;
    assert!(!stale(&data));
    let opened = unlock(
        &header,
        &slot.id,
        &Secret::Password(&moved.export_key),
        Some(header.epoch),
    )
    .expect("unlocks with the new export key");
    assert_eq!(opened.export(), keys.export());

    // Once the previous setup is gone, alice still signs in: her record moved.
    let after = opaque_app_on(&fakes, &new, None).await;
    let last = login(&after).await;
    assert_eq!(last.export_key, next);
}

#[tokio::test]
async fn a_record_left_behind_fails_once_the_previous_setup_is_gone() {
    let fakes = Fakes::new();
    let (old, new) = (generate_setup(), generate_setup());
    let before = opaque_app_on(&fakes, &old, None).await;
    opaque_sign_up(&before, "alice", PASSWORD).await;

    // A client that ignores the grant keeps signing in during the rotation...
    let rotated = opaque_app_on(&fakes, &new, Some(&old)).await;
    assert!(login(&rotated).await.rekey.is_some());
    assert!(login(&rotated).await.rekey.is_some());

    // ...and gets the fake answer once the previous setup is removed.
    let after = opaque_app_on(&fakes, &new, None).await;
    let (login, request) = Login::start(PASSWORD).expect("starts");
    let body = json!({ "username": "alice", "credentialRequest": encode(&request) });
    let started = call(
        &after,
        "POST",
        "/api/auth/opaque/login/start",
        None,
        Some(body),
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    assert!(
        login
            .finish(
                PASSWORD,
                &bytes(&started.body["data"]["credentialResponse"])
            )
            .is_err()
    );
}
