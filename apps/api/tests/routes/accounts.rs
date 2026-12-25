//! The sign-in methods, signup requests, and password recovery through the mounted rsauth routes
//! (`docs/env.md`, "Authentication"): the wiring only, since rsauth tests the rules. Mail goes to
//! the fakes' mailer and links open the web app's pages.

use std::time::Duration;

use axum::Router;
use axum::http::StatusCode;
use rsauth::base64url::encode;
use rsauth::testing::{FakeMailer, FakeOpaque, FakeVerifier, Fakes};
use rsauth::{Mail, Purpose, bind_to_server};
use serde_json::{Value, json};

use crate::helpers::testing::{ADMIN_MAIL, PASSWORD, PUBLIC_URL, call, get, sign_up, signin_app};

const ADDRESS: &str = "jane@example.com";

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
}

#[tokio::test]
async fn email_code_signs_in() {
    let (app, fakes) = signin_app().await;
    let body = json!({ "email": ADDRESS });
    let response = call(&app, "POST", "/api/auth/email/start", None, Some(body)).await;
    assert_eq!(response.status, StatusCode::ACCEPTED, "{}", response.body);
    assert!(response.body["data"]["expiresInSecs"].is_u64());

    let sent = mail(&fakes, ADDRESS, Purpose::SignIn).await;
    assert!(sent.subject().contains("Taskies"));
    let link = sent.link().expect("link");
    assert!(link.starts_with("http://localhost:4000/auth/email#token="));
    let body = json!({ "email": ADDRESS, "code": sent.code() });
    let response = call(&app, "POST", "/api/auth/email/verify", None, Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    let token = response.body["data"]["token"].as_str().expect("token");
    let sync = call(&app, "GET", "/api/v1/sync/status", Some(token), None).await;
    assert_eq!(sync.status, StatusCode::OK, "{}", sync.body);
}

#[tokio::test]
async fn email_link_signs_in_once() {
    let (app, fakes) = signin_app().await;
    let body = json!({ "email": ADDRESS });
    call(&app, "POST", "/api/auth/email/start", None, Some(body)).await;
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
    let bound = bind_to_server(PUBLIC_URL, "nonce-1");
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

#[tokio::test]
async fn mails_a_recovery_link_to_the_web_page() {
    let (app, fakes) = signin_app().await;
    let session = sign_up(&app, "root").await;
    // Recovery mails only an address the account confirmed.
    let body = json!({ "email": ADDRESS });
    let response = call(
        &app,
        "POST",
        "/api/auth/email/change",
        Some(&session),
        Some(body),
    )
    .await;
    assert_eq!(response.status, StatusCode::ACCEPTED, "{}", response.body);
    let sent = mail(&fakes, ADDRESS, Purpose::Change).await;
    let body = json!({ "code": sent.code() });
    let path = "/api/auth/email/confirm";
    let response = call(&app, "POST", path, Some(&session), Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);

    let body = json!({ "email": ADDRESS });
    let response = call(&app, "POST", "/api/auth/password/forgot", None, Some(body)).await;
    assert_eq!(response.status, StatusCode::ACCEPTED, "{}", response.body);
    let sent = mail(&fakes, ADDRESS, Purpose::Recover).await;
    let link = sent.link().expect("link");
    assert!(link.starts_with("http://localhost:4000/auth/recover#token="));
    let body = json!({ "token": token(link) });
    let response = call(&app, "POST", "/api/auth/password/reset", None, Some(body)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert_eq!(response.body["data"]["user"]["username"], "root");
    assert!(response.body["data"]["enrollment"].is_string());
    // Every session ends.
    let me = call(&app, "GET", "/api/auth/me", Some(&session), None).await;
    assert_eq!(me.status, StatusCode::UNAUTHORIZED);
}
