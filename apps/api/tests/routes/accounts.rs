//! The sign-in methods, signup requests, and password recovery through the mounted rsauth routes
//! (`docs/env.md`, "Authentication"): the wiring only, since rsauth tests the rules. Mail goes to
//! the fakes' mailer and links open the web app's pages.

use std::{net::SocketAddr, time::Duration};

use axum::Router;
use axum::http::StatusCode;
use rsauth::base64url::{decode, encode};
use rsauth::opaque::Registration;
use rsauth::testing::{FakeMailer, FakeOpaque, FakeVerifier, Fakes};
use rsauth::vault::{Access, Keys, Memory, OsRandom, RecoveryKey, new_id};
use rsauth::{Mail, Purpose, bind_to_server, code_for_server};
use serde_json::{Value, json};
use taskies_client::{BridgeError, signin, sync, vault};

use crate::helpers::testing::{
    ADMIN_MAIL, PASSWORD, PUBLIC_URL, TestResponse, call, email_captcha, get, listen,
    opaque_login_start, opaque_proof, opaque_sign_up, reach, recovery_app, sign_up, signin_app,
    vault_identity,
};

const ADDRESS: &str = "jane@example.com";
const NEW_PASSWORD: &str = "a new and longer password";

fn code(mail: &Mail) -> String {
    code_for_server(PUBLIC_URL, mail.code())
        .expect("valid server origin")
        .expect("server-bound code")
}

/// The newest mail of `purpose` to `address`; the routes send after answering.
async fn mail(fakes: &Fakes, address: &str, purpose: Purpose) -> Mail {
    for _ in 0..200 {
        let sent = fakes.mailer.sent().into_iter().rev();
        if let Some(mail) = sent
            .into_iter()
            .find(|mail| mail.to() == address && mail.purpose() == purpose)
        {
            return mail;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no {purpose:?} mail to {address}");
}

/// The token of a link (`#token=...`).
fn token(link: &str) -> String {
    let (_, fragment) = link.split_once("#token=").expect("token fragment");
    fragment.to_owned()
}

async fn start_mail(app: &Router, route: &str, email: &str) -> TestResponse {
    let answer = email_captcha(app).await;
    call(
        app,
        "POST",
        route,
        None,
        Some(json!({ "email": email, "captcha": answer })),
    )
    .await
}

#[tokio::test]
async fn setup_reports_every_method() {
    let (app, _) = signin_app().await;
    let response = get(app, "/api/auth/setup").await;
    assert_eq!(response.status, StatusCode::OK);
    let data = &response.body["data"];
    assert_eq!(data["methods"], json!(["password", "oidc", "email"]));
    assert_eq!(data["oidc"]["name"], "Authelia");
    assert_eq!(data["oidc"]["clientId"], "taskies");
    assert!(data["oidc"]["issuer"].is_string());
    assert_eq!(data["registration"], "pending");
    assert_eq!(data["passwordRecovery"], true);
    assert_eq!(data["emailCaptcha"], true);
}

#[tokio::test]
async fn email_code_signs_in() {
    let (app, fakes) = signin_app().await;
    let start = "/api/auth/email/start";
    let missing = call(&app, "POST", start, None, Some(json!({ "email": ADDRESS }))).await;
    assert_eq!(missing.status, StatusCode::BAD_REQUEST);
    assert_eq!(missing.body["code"], "INVALID_CAPTCHA");
    let answer = email_captcha(&app).await;
    let body = json!({ "email": ADDRESS, "captcha": answer });
    let response = call(&app, "POST", start, None, Some(body.clone())).await;
    assert_eq!(response.status, StatusCode::ACCEPTED, "{}", response.body);
    assert!(response.body["data"]["expiresInSecs"].is_u64());
    let request = response.body["data"]["request"]
        .as_str()
        .expect("request handle");
    let replay = call(&app, "POST", start, None, Some(body)).await;
    assert_eq!(replay.status, StatusCode::BAD_REQUEST);
    assert_eq!(replay.body["code"], "INVALID_CAPTCHA");

    let sent = mail(&fakes, ADDRESS, Purpose::SignIn).await;
    assert!(sent.subject().contains("Taskies"));
    let link = sent.link().expect("link");
    assert!(link.starts_with("http://localhost:4000/auth/email#token="));
    let body = json!({ "email": ADDRESS, "code": code(&sent), "request": request });
    let response = call(&app, "POST", "/api/auth/email/verify", None, Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    let token = response.body["data"]["token"].as_str().expect("token");
    let known = call(&app, "POST", "/api/auth/email/device", Some(token), None).await;
    assert_eq!(known.status, StatusCode::OK);
    assert!(known.body["data"]["device"].is_string());
    let sync = call(&app, "GET", "/api/v1/sync/status", Some(token), None).await;
    assert_eq!(sync.status, StatusCode::OK, "{}", sync.body);
}

#[tokio::test]
async fn rust_client_sends_the_browser_proof_and_receives_a_device_allowance() {
    let (app, fakes) = signin_app().await;
    let server = reach(listen(&app).await);
    let proof = email_captcha(&app).await;
    let request = signin::request_email(&server, ADDRESS, None, Some(&proof), "Taskies Rust test")
        .await
        .expect("send with CAPTCHA");
    let sent = mail(&fakes, ADDRESS, Purpose::SignIn).await;
    let session = signin::email(
        &server,
        ADDRESS,
        sent.code(),
        &request,
        "Taskies Rust test",
        None,
    )
    .await
    .expect("sign in with request and full code");
    assert_eq!(session.email.as_deref(), Some(ADDRESS));
    let device = signin::known_email_device(&server, &session)
        .await
        .expect("known device");
    assert!(!device.device.is_empty());
}

#[tokio::test]
async fn email_link_signs_in_once() {
    let (app, fakes) = signin_app().await;
    let response = start_mail(&app, "/api/auth/email/start", ADDRESS).await;
    assert_eq!(response.status, StatusCode::ACCEPTED);
    let sent = mail(&fakes, ADDRESS, Purpose::SignIn).await;
    let body = json!({ "token": FakeMailer::token(&sent).expect("token") });
    let first = call(
        &app,
        "POST",
        "/api/auth/email/verify",
        None,
        Some(body.clone()),
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.body);
    let again = call(&app, "POST", "/api/auth/email/verify", None, Some(body)).await;
    assert_eq!(again.status, StatusCode::UNAUTHORIZED);
    assert_eq!(again.body["code"], "INVALID_CODE");
}

#[tokio::test]
async fn oidc_exchange_needs_the_nonce() {
    let (app, fakes) = signin_app().await;
    let bound = bind_to_server(PUBLIC_URL, "nonce-1").expect("valid server origin");
    let identity = FakeVerifier::openid("sub-jane", Some("jane"), Some("Jane"), &bound);
    fakes.oidc.accept("id.jane", identity);
    let wrong = json!({ "idToken": "id.jane", "nonce": "nonce-2" });
    let response = call(&app, "POST", "/api/auth/oidc/session", None, Some(wrong)).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    let body = json!({ "idToken": "id.jane", "nonce": "nonce-1" });
    let response = call(&app, "POST", "/api/auth/oidc/session", None, Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    // New accounts wait for approval by default.
    assert_eq!(response.body["data"]["user"]["pending"], true);
}

/// A password sign-up after the first account: it waits for approval. Returns its session.
async fn pending_sign_up(app: &Router, username: &str) -> String {
    let start = json!({
        "username": username,
        "registrationRequest": encode(&FakeOpaque::request()),
    });
    let path = "/api/auth/opaque/register/start";
    let started = call(app, "POST", path, None, Some(start)).await;
    assert_eq!(started.status, StatusCode::OK, "{}", started.body);
    let finish = json!({
        "registration": started.body["data"]["registration"],
        "displayName": "Jane",
        "registrationRecord": encode(&FakeOpaque::upload(PASSWORD)),
    });
    let path = "/api/auth/opaque/register/finish";
    let response = call(app, "POST", path, None, Some(finish)).await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.body);
    assert_eq!(response.body["data"]["user"]["pending"], true);
    response.body["data"]["token"]
        .as_str()
        .expect("token")
        .to_owned()
}

#[tokio::test]
async fn approves_a_signup_request_from_the_mailed_link() {
    let (app, fakes) = signin_app().await;
    let admin = sign_up(&app, "root").await;
    let pending = pending_sign_up(&app, "jane").await;
    // A pending session cannot sync until approved.
    let sync = call(&app, "GET", "/api/v1/sync/status", Some(&pending), None).await;
    assert_eq!(sync.status, StatusCode::FORBIDDEN, "{}", sync.body);

    let body = json!({ "email": ADDRESS, "note": "Jane from the book club" });
    let response = call(&app, "POST", "/api/auth/signup", Some(&pending), Some(body)).await;
    assert_eq!(response.status, StatusCode::ACCEPTED, "{}", response.body);
    let sent = mail(&fakes, ADMIN_MAIL, Purpose::Signup).await;
    let approve = sent.link().expect("approve link");
    assert!(approve.starts_with("http://localhost:4000/auth/signup#token="));
    let link = json!({ "token": token(approve) });

    // The decision page needs a signed-in administrator.
    let path = "/api/auth/signup/review";
    let anonymous = call(&app, "POST", path, None, Some(link.clone())).await;
    assert_eq!(
        anonymous.status,
        StatusCode::UNAUTHORIZED,
        "{}",
        anonymous.body
    );
    let review = call(&app, "POST", path, Some(&admin), Some(link.clone())).await;
    assert_eq!(review.status, StatusCode::OK, "{}", review.body);
    let data: &Value = &review.body["data"];
    assert_eq!(data["verdict"], "approve");
    assert_eq!(data["note"], "Jane from the book club");
    assert_eq!(data["emailVerified"], false);

    let path = "/api/auth/signup/decide";
    let decided = call(&app, "POST", path, Some(&admin), Some(link.clone())).await;
    assert_eq!(decided.status, StatusCode::OK, "{}", decided.body);
    assert_eq!(decided.body["data"]["user"]["pending"], false);
    let sync = call(&app, "GET", "/api/v1/sync/status", Some(&pending), None).await;
    assert_eq!(sync.status, StatusCode::OK, "{}", sync.body);
    // The person is told; the link works once.
    mail(&fakes, ADDRESS, Purpose::Approved).await;
    let again = call(&app, "POST", path, Some(&admin), Some(link)).await;
    assert_eq!(again.status, StatusCode::UNAUTHORIZED);
    assert_eq!(again.body["code"], "INVALID_CODE");
}

/// A password account whose recovery address has completed the ordinary verification flow.
async fn confirm_recovery_address(app: &Router, fakes: &Fakes, session: &str) {
    let path = "/api/auth/email/change";
    let body = json!({ "email": ADDRESS });
    let refused = call(app, "POST", path, Some(session), Some(body.clone())).await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{}", refused.body);
    assert_eq!(refused.body["code"], "REAUTH_REQUIRED");

    // Confirm the password on the session that will change the recovery address.
    let proof = opaque_proof(app, "root", PASSWORD).await;
    let confirmed = call(
        app,
        "POST",
        "/api/auth/opaque/confirm",
        Some(session),
        Some(proof),
    )
    .await;
    assert_eq!(
        confirmed.status,
        StatusCode::NO_CONTENT,
        "{}",
        confirmed.body
    );

    // Recovery mails only an address the account confirmed.
    let response = call(app, "POST", path, Some(session), Some(body)).await;
    assert_eq!(response.status, StatusCode::ACCEPTED, "{}", response.body);
    let sent = mail(fakes, ADDRESS, Purpose::Change).await;
    let body = json!({ "code": code(&sent) });
    let path = "/api/auth/email/confirm";
    let response = call(app, "POST", path, Some(session), Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
}

#[tokio::test]
async fn mails_a_recovery_link_to_the_web_page() {
    let (app, fakes) = recovery_app().await;
    let session = opaque_sign_up(&app, "root", PASSWORD).await;
    confirm_recovery_address(&app, &fakes, &session).await;

    let response = start_mail(&app, "/api/auth/password/forgot", ADDRESS).await;
    assert_eq!(response.status, StatusCode::ACCEPTED, "{}", response.body);
    let sent = mail(&fakes, ADDRESS, Purpose::Recover).await;
    let link = sent.link().expect("link");
    assert!(link.starts_with("http://localhost:4000/auth/recover#token="));
    let body = json!({ "token": token(link) });
    let response = call(&app, "POST", "/api/auth/password/reset", None, Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert_eq!(response.body["data"]["user"]["username"], "root");
    assert!(response.body["data"]["enrollment"].is_string());
    assert!(response.body["data"]["expiresAt"].is_string());
    // Every session ends.
    let me = call(&app, "GET", "/api/auth/me", Some(&session), None).await;
    assert_eq!(me.status, StatusCode::UNAUTHORIZED);
}

async fn enroll_recovered_password(app: &Router, enrollment: &Value) -> Value {
    let (registration, request) = Registration::start(NEW_PASSWORD, 15).expect("start OPAQUE");
    let start = call(
        app,
        "POST",
        "/api/auth/opaque/enroll/start",
        None,
        Some(json!({ "enrollment": enrollment, "registrationRequest": encode(&request) })),
    )
    .await;
    assert_eq!(start.status, StatusCode::OK);
    let response = start.body["data"]["registrationResponse"]
        .as_str()
        .and_then(decode)
        .expect("registration response");
    let registered = registration
        .finish(NEW_PASSWORD, &response)
        .expect("finish OPAQUE");
    let finish = call(
        app,
        "POST",
        "/api/auth/opaque/enroll/finish",
        None,
        Some(json!({
            "registration": start.body["data"]["registration"],
            "registrationRecord": encode(&registered.upload),
        })),
    )
    .await;
    assert_eq!(finish.status, StatusCode::OK);
    finish.body["data"].clone()
}

async fn sign_in_after_recovery(app: &Router, password: &str) -> String {
    let proof = opaque_proof(app, "root", password).await;
    let signed = call(
        app,
        "POST",
        "/api/auth/opaque/login/finish",
        None,
        Some(proof),
    )
    .await;
    assert_eq!(signed.status, StatusCode::OK);
    signed.body["data"]["token"]
        .as_str()
        .expect("session")
        .to_owned()
}

async fn device_only_vault(app: &Router, session: &str, recovery: &RecoveryKey) -> Keys {
    let keys = Keys::generate(&mut OsRandom);
    let identity = vault_identity(app, session, &mut OsRandom).await;
    let id = new_id(&mut OsRandom);
    let slot = keys
        .recovery(&mut OsRandom, &id, "Recovery key", recovery)
        .expect("slot");
    let header = keys
        .create(&mut OsRandom, &identity, vec![slot], None, 1)
        .expect("vault");
    let response = call(
        app,
        "POST",
        "/api/auth/vault",
        Some(session),
        Some(json!(header)),
    )
    .await;
    assert_eq!(response.status, StatusCode::CREATED);
    keys
}

async fn seed_recovery_record(app: &Router, session: &str, keys: &Keys) -> Value {
    let label =
        json!({ "id": "before-reset", "name": "Before reset", "createdAt": 1, "updatedAt": 1 });
    let sealed = taskies_crypto::seal(keys, &mut OsRandom, "labels", "before-reset", &label)
        .expect("seal fixture record");
    let pushed = call(app, "POST", "/api/v1/sync", Some(session), Some(json!({
        "cursor": 0,
        "push": [{ "kind": "labels", "id": "before-reset", "data": sealed, "updatedAt": 1, "base": null }],
    }))).await;
    assert_eq!(pushed.status, StatusCode::OK);
    assert_eq!(pushed.body["accepted"][0]["id"], "before-reset");
    label
}

async fn redeem_recovery(app: &Router, fakes: &Fakes, session: &str, end_to_end: bool) -> Value {
    let forgot = "/api/auth/password/forgot";
    let unknown = start_mail(app, forgot, "unknown@example.com").await;
    let accepted = start_mail(app, forgot, ADDRESS).await;
    assert_eq!(unknown.status, StatusCode::ACCEPTED);
    assert_eq!(accepted.status, unknown.status);
    assert_eq!(
        accepted.body["data"]["expiresInSecs"],
        unknown.body["data"]["expiresInSecs"]
    );
    assert!(unknown.body["data"]["request"].is_string());
    assert!(accepted.body["data"]["request"].is_string());
    let sent = mail(fakes, ADDRESS, Purpose::Recover).await;
    // Same-server code in the managed case, the mailed link in the device-only case.
    let credential = if end_to_end {
        json!({ "token": token(sent.link().expect("recovery link")) })
    } else {
        json!({ "email": ADDRESS, "code": code(&sent), "request": accepted.body["data"]["request"] })
    };
    let reset = "/api/auth/password/reset";
    let redeemed = call(app, "POST", reset, None, Some(credential.clone())).await;
    assert_eq!(redeemed.status, StatusCode::OK);
    let expired = call(app, "GET", "/api/auth/me", Some(session), None).await;
    assert_eq!(expired.status, StatusCode::UNAUTHORIZED);
    let replayed = call(app, "POST", reset, None, Some(credential)).await;
    assert_eq!(replayed.status, StatusCode::UNAUTHORIZED);
    assert_eq!(replayed.body["code"], "INVALID_CODE");
    redeemed.body["data"]["enrollment"].clone()
}

async fn replace_recovered_password(app: &Router, enrollment: &Value, end_to_end: bool) {
    // An interrupted enrollment leaves the password usable until the change completes.
    let interrupted = sign_in_after_recovery(app, PASSWORD).await;
    let set = enroll_recovered_password(app, enrollment).await;
    assert_eq!(set["signInEmail"], ADDRESS);
    assert_eq!(
        set["contentNeedsKey"].as_bool().unwrap_or(false),
        end_to_end
    );
    let revoked = call(app, "GET", "/api/auth/me", Some(&interrupted), None).await;
    assert_eq!(revoked.status, StatusCode::UNAUTHORIZED);
    let (old, _, response) = opaque_login_start(app, "root", PASSWORD).await;
    assert!(old.finish(PASSWORD, &response).is_err());
}

async fn assert_recovery_record(app: &Router, session: &str, keys: &Keys, expected: &Value) {
    let pulled = call(app, "POST", "/api/v1/sync", Some(session), Some(json!({}))).await;
    assert_eq!(pulled.status, StatusCode::OK);
    assert_eq!(pulled.body["pull"][0]["id"], "before-reset");
    let envelope = taskies_crypto::parse(&pulled.body["pull"][0]["data"]).expect("sealed fixture");
    assert_eq!(
        taskies_crypto::open(keys, "labels", "before-reset", &envelope).expect("open fixture"),
        *expected
    );
}

async fn recovery_keeps_sync_data(recovery: Option<RecoveryKey>) {
    let (app, fakes) = recovery_app().await;
    let session = opaque_sign_up(&app, "root", PASSWORD).await;
    confirm_recovery_address(&app, &fakes, &session).await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listener");
    let server = reach(listener.local_addr().expect("local address"));
    let service = app
        .clone()
        .into_make_service_with_connect_info::<SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, service).await });
    let keys = if let Some(recovery) = &recovery {
        device_only_vault(&app, &session, recovery).await
    } else {
        sync::setup(&server, &session, &Memory::default())
            .await
            .expect("first sign-in");
        sync::follow(&server, &session, None, &Memory::default())
            .await
            .expect("open server vault")
            .0
    };

    let label = seed_recovery_record(&app, &session, &keys).await;
    drop(keys);

    let end_to_end = recovery.is_some();
    let enrollment = redeem_recovery(&app, &fakes, &session, end_to_end).await;
    replace_recovered_password(&app, &enrollment, end_to_end).await;

    let fresh = sign_in_after_recovery(&app, NEW_PASSWORD).await;
    let opened = sync::follow(&server, &fresh, None, &Memory::default()).await;
    let keys = if let Some(recovery) = recovery {
        assert!(matches!(opened, Err(BridgeError::Locked)));
        let header = sync::vault(&server, &fresh)
            .await
            .expect("read vault")
            .expect("vault");
        assert_eq!(header.access(), Access::EndToEnd);
        vault::unlock(&server, &fresh, header, None, &recovery.format(), None)
            .await
            .expect("unlock with existing recovery key")
    } else {
        opened
            .expect("fresh device opens data through the server")
            .0
    };
    assert_recovery_record(&app, &fresh, &keys, &label).await;
}

#[tokio::test]
async fn password_reset_code_preserves_server_openable_sync_data() {
    recovery_keeps_sync_data(None).await;
}

#[tokio::test]
async fn password_reset_link_preserves_device_only_sync_data() {
    recovery_keeps_sync_data(Some(RecoveryKey::generate(&mut OsRandom))).await;
}

#[tokio::test]
async fn administrator_invites_and_disables_an_account_with_registration_off() {
    use crate::helpers::testing::{closed_registration_app, sign_in};

    let app = closed_registration_app().await;
    assert_eq!(
        get(app.clone(), "/api/auth/setup").await.body["data"]["registration"],
        "off"
    );
    let administrator = sign_up(&app, "operator").await;
    let invite = call(
        &app,
        "POST",
        "/api/admin/users/invite",
        Some(&administrator),
        Some(json!({ "username": "colleague", "displayName": "Colleague", "role": "user" })),
    )
    .await;
    assert_eq!(invite.status, StatusCode::CREATED);
    let account = &invite.body["data"];
    let id = account["user"]["id"].as_str().expect("user id");
    let registered = call(
        &app,
        "POST",
        "/api/auth/opaque/enroll/start",
        None,
        Some(json!({
            "enrollment": account["enrollment"],
            "registrationRequest": encode(&FakeOpaque::request()),
        })),
    )
    .await;
    assert_eq!(registered.status, StatusCode::OK);
    let finish = call(
        &app,
        "POST",
        "/api/auth/opaque/enroll/finish",
        None,
        Some(json!({
            "registration": registered.body["data"]["registration"],
            "registrationRecord": encode(&FakeOpaque::upload(PASSWORD)),
        })),
    )
    .await;
    assert_eq!(finish.status, StatusCode::OK);
    let signed = sign_in(&app, "colleague", PASSWORD).await;
    assert_eq!(signed.status, StatusCode::OK);
    let token = signed.body["data"]["token"].as_str().expect("session");
    let sync_path = "/api/v1/sync/status";
    let before = call(&app, "GET", sync_path, Some(token), None).await;
    assert_eq!(before.status, StatusCode::OK);
    let member_view = call(&app, "GET", "/api/admin/users", Some(token), None).await;
    assert_eq!(member_view.status, StatusCode::FORBIDDEN);
    let listed = call(&app, "GET", "/api/admin/users", Some(&administrator), None).await;
    assert_eq!(listed.status, StatusCode::OK);
    assert_eq!(listed.body["total"], 2);
    let disabled = call(
        &app,
        "PATCH",
        &format!("/api/admin/users/{id}"),
        Some(&administrator),
        Some(json!({ "disabled": true })),
    )
    .await;
    assert_eq!(disabled.status, StatusCode::OK);
    assert_eq!(disabled.body["data"]["disabled"], true);
    let after = call(&app, "GET", sync_path, Some(token), None).await;
    assert_eq!(after.status, StatusCode::UNAUTHORIZED);
}
