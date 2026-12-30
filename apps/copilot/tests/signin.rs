//! Sign-in through the plugin's tool entry point. The mail is the RSAuth ADR-027 test vector.

use std::collections::{HashMap, VecDeque};
use std::pin::pin;
use std::sync::Mutex;
use std::task::{Context, Poll, Waker};

use http::Method;
use serde_json::{Value, json};
use taskies_client::{Answer, Api, BridgeError, BridgeResult, Memory, Profile};
use taskies_copilot::session::{AGENT, advice};
use taskies_copilot::{Device, Session};
use taskies_tools::rpc::Call;

const ORIGIN: &str = "https://auth.example";
const EMAIL: &str = "person@example.org";
const CODE: &str = "abcd-efgh-e35d";

#[derive(Default)]
struct Settings(Mutex<HashMap<String, String>>);

impl Settings {
    fn enter(&self, key: &str, value: &str) {
        self.0.lock().unwrap().insert(key.into(), value.into());
    }

    fn get(&self, key: &str) -> Option<String> {
        self.0.lock().unwrap().get(key).cloned()
    }
}

impl Device for Settings {
    async fn secret(&self, key: &str) -> BridgeResult<Option<String>> {
        Ok(self.get(key))
    }

    async fn keep(&self, key: &str, value: Option<&str>) -> BridgeResult<()> {
        if let Some(value) = value {
            self.enter(key, value);
        } else {
            self.0.lock().unwrap().remove(key);
        }
        Ok(())
    }

    async fn read(&self, _: &str) -> BridgeResult<Option<String>> {
        Ok(None)
    }

    async fn write(&self, _: &str, _: &str) -> BridgeResult<()> {
        panic!("no secrets in plain storage")
    }
}

type Exchange<'a> = (&'a str, Value, u16, Value);

struct Server<'a> {
    origin: &'a str,
    replies: Mutex<VecDeque<Exchange<'a>>>,
}

impl Api for Server<'_> {
    async fn send_as(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&Value>,
        agent: &str,
    ) -> BridgeResult<Answer> {
        let (expected, input, status, reply) = self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected request");
        assert_eq!(agent, AGENT);
        assert_eq!(path, expected);
        match path {
            "api/auth/vault" => {
                assert_eq!(method, Method::GET);
                assert_eq!(token, Some("session-token"));
                assert!(body.is_none());
            }
            "api/auth/setup" => {
                assert_eq!(method, Method::GET);
                assert_eq!(token, None);
                assert!(body.is_none());
            }
            "api/auth/email/device" => {
                assert_eq!(method, Method::POST);
                assert_eq!(token, Some("session-token"));
                assert!(body.is_none());
            }
            _ => {
                assert_eq!(method, Method::POST);
                assert_eq!(token, None);
                assert_eq!(body, Some(&input));
            }
        };
        let body = if reply.get("code").is_some() {
            reply
        } else {
            json!({"data":reply})
        };
        Ok(Answer { status, body })
    }

    fn agent(&self) -> &str {
        AGENT
    }
    fn origin(&self) -> &str {
        self.origin
    }
    fn now(&self) -> i64 {
        0
    }
    fn fill(&self, _: &mut [u8]) {
        panic!("no record access before the vault check")
    }
}

fn run(settings: &Settings, origin: &str, replies: Vec<Exchange<'_>>) -> BridgeError {
    let server = Server {
        origin,
        replies: Mutex::new(replies.into()),
    };
    let call = Call {
        id: Value::Null,
        name: "search_tasks".into(),
        // Even a chat that supplies every field must not influence the plugin's sign-in.
        arguments: json!({"email-code":"SEND", "second-factor":"999999", "password":"ignored", "captcha-response":"ignored"}),
        resource: None,
    };
    let mut session = Session::default();
    let mut request = pin!(session.call(settings, &server, origin, &call));
    let Poll::Ready(Err(error)) = request
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    else {
        panic!("expected sign-in or vault check to stop the call")
    };
    assert!(server.replies.lock().unwrap().is_empty());
    assert!(settings.get("email-code").is_none());
    assert!(settings.get("second-factor").is_none());
    error
}

fn verify_request(request: &str, status: u16, body: Value) -> Exchange<'static> {
    (
        "api/auth/email/verify",
        json!({"email":EMAIL,"code":"ABCDEFGH","request":request}),
        status,
        body,
    )
}

fn verify(status: u16, body: Value) -> Exchange<'static> {
    verify_request("first-request", status, body)
}

fn mail(settings: &Settings, request: &str, device: Option<&str>) -> BridgeError {
    settings.enter("email-code", "SEND");
    let setup = (
        "api/auth/setup",
        Value::Null,
        200,
        json!({"emailCaptcha":false}),
    );
    let mut body = json!({"email":EMAIL});
    if let Some(device) = device {
        body["device"] = json!(device);
    }
    let start = (
        "api/auth/email/start",
        body,
        202,
        json!({"expiresInSecs":300,"request":request}),
    );
    run(settings, ORIGIN, vec![setup, start])
}

fn challenge(factor: &str) -> Value {
    json!({"status":"mfa_required","challenge":"single-use","factors":[factor]})
}

#[test]
fn only_private_settings_can_request_a_mail_or_start_sign_in() {
    let settings = Settings::default();
    settings.enter("username", EMAIL);
    assert!(matches!(
        run(&settings, ORIGIN, vec![]),
        BridgeError::SignedOut
    ));
    let error = mail(&settings, "first-request", None);
    assert!(advice(&error).contains("never in the chat"));
    assert!(matches!(
        run(&settings, ORIGIN, vec![]),
        BridgeError::SignedOut
    ));
}

#[test]
fn captcha_required_points_to_browser_verification_before_requesting_mail() {
    let settings = Settings::default();
    settings.enter("username", EMAIL);
    settings.enter("email-code", "SEND");
    let setup = (
        "api/auth/setup",
        Value::Null,
        200,
        json!({"emailCaptcha":true}),
    );
    let error = run(&settings, ORIGIN, vec![setup]);
    let BridgeError::Usage(message) = error else {
        panic!("{error:?}");
    };
    assert!(message.contains(&format!("{ORIGIN}/auth/captcha")));
}

#[test]
fn a_private_browser_proof_is_forwarded_and_consumed_when_sending_mail() {
    let settings = Settings::default();
    settings.enter("username", EMAIL);
    settings.enter("captcha-response", "from-browser");
    assert!(matches!(
        run(&settings, ORIGIN, vec![]),
        BridgeError::SignedOut
    ));
    settings.enter("email-code", "SEND");
    let setup = (
        "api/auth/setup",
        Value::Null,
        200,
        json!({"emailCaptcha":true}),
    );
    let start = (
        "api/auth/email/start",
        json!({"email":EMAIL,"captcha":"from-browser"}),
        202,
        json!({"expiresInSecs":300,"request":"first-request"}),
    );
    assert!(matches!(
        run(&settings, ORIGIN, vec![setup, start]),
        BridgeError::Usage(_)
    ));
    assert!(settings.get("captcha-response").is_none());
}

#[test]
fn a_code_for_another_server_or_without_its_tag_never_leaves_the_device() {
    let settings = Settings::default();
    settings.enter("username", EMAIL);
    mail(&settings, "first-request", None);
    for (origin, code) in [("https://other.example", CODE), (ORIGIN, "ABCD-EFGH")] {
        settings.enter("email-code", code);
        assert!(matches!(
            run(&settings, origin, vec![]),
            BridgeError::Usage(_)
        ));
    }
}

#[test]
fn email_with_or_without_a_second_step_opens_a_private_session() {
    for second in [
        None,
        Some(("totp", "123456")),
        Some(("recovery_code", "ABCDE-FGHJK")),
    ] {
        let settings = Settings::default();
        settings.enter("username", EMAIL);
        mail(&settings, "first-request", None);
        settings.enter("email-code", CODE);
        let signed = json!({"token":"session-token","user":{"id":"account"}});
        let mut replies = if let Some((factor, code)) = second {
            settings.enter("second-factor", code);
            vec![
                verify(202, challenge(factor)),
                (
                    "api/auth/mfa/verify",
                    json!({"challenge":"single-use","code":code}),
                    200,
                    signed,
                ),
            ]
        } else {
            vec![verify(200, signed)]
        };
        // The account exists. Stop the tool before it can read any records.
        let header =
            json!({"scheme":"rsauth/v1","kid":"id","epoch":1,"verifier":"v","seal":"s","slots":[]});
        replies.push(("api/auth/vault", Value::Null, 200, header));
        replies.push(("api/auth/vault", Value::Null, 503, Value::Null));
        assert!(matches!(
            run(&settings, ORIGIN, replies),
            BridgeError::Server { status: 503, .. }
        ));
        let profile: Profile = serde_json::from_str(&settings.get("session").unwrap()).unwrap();
        assert_eq!(profile.token, "session-token");
        settings.enter("username", "different@example.org");
        assert!(matches!(
            run(&settings, ORIGIN, vec![]),
            BridgeError::SignedOut
        ));
    }
}

#[test]
fn a_missing_unsupported_or_rejected_second_factor_cannot_open_a_session() {
    let settings = Settings::default();
    settings.enter("username", EMAIL);
    mail(&settings, "first-request", None);
    settings.enter("email-code", CODE);
    let error = run(&settings, ORIGIN, vec![verify(202, challenge("totp"))]);
    assert!(matches!(error, BridgeError::SecondStep));
    assert!(advice(&error).contains("never in the chat"));
    for step in [
        challenge("webauthn"),
        json!({"status":"mfa_enrollment_required"}),
    ] {
        settings.enter("email-code", CODE);
        settings.enter("second-factor", "123456");
        assert!(matches!(
            run(&settings, ORIGIN, vec![verify(202, step)]),
            BridgeError::Usage(_)
        ));
    }
    settings.enter("email-code", CODE);
    settings.enter("second-factor", "123456");
    let denied = (
        "api/auth/mfa/verify",
        json!({"challenge":"single-use","code":"123456"}),
        401,
        Value::Null,
    );
    let error = run(
        &settings,
        ORIGIN,
        vec![verify(202, challenge("totp")), denied],
    );
    assert!(matches!(error, BridgeError::Usage(_)));
    assert!(!advice(&error).contains("123456"));
    assert!(settings.get("session").is_none());
}

#[test]
fn keeps_the_previous_request_and_remembers_the_verified_email_device() {
    let settings = Settings::default();
    settings.enter("username", EMAIL);
    mail(&settings, "first-request", None);
    mail(&settings, "latest-request", None);
    settings.enter("email-code", CODE);
    assert!(matches!(
        run(
            &settings,
            ORIGIN,
            vec![verify_request(
                "latest-request",
                401,
                json!({"code":"INVALID_CODE"})
            )]
        ),
        BridgeError::Usage(_)
    ));
    settings.enter("email-code", &format!("PREVIOUS {CODE}"));
    let signed = json!({"token":"session-token","user":{"id":"account","email":EMAIL}});
    let vault =
        json!({"scheme":"rsauth/v1","kid":"id","epoch":1,"verifier":"v","seal":"s","slots":[]});
    let known = json!({"device":"known-device","expiresAt":"2035-01-01T00:00:00Z"});
    let exchanges = vec![
        verify(200, signed),
        ("api/auth/vault", Value::Null, 200, vault),
        ("api/auth/email/device", Value::Null, 200, known),
        ("api/auth/vault", Value::Null, 503, Value::Null),
    ];
    assert!(matches!(
        run(&settings, ORIGIN, exchanges),
        BridgeError::Server { status: 503, .. }
    ));
    let error = mail(&settings, "fresh-request", Some("known-device"));
    assert!(matches!(error, BridgeError::Usage(_)));

    let mail_key = format!("mail.{}", Memory::place(ORIGIN, EMAIL));
    let mut stored: Value = serde_json::from_str(&settings.get(&mail_key).unwrap()).unwrap();
    stored["device"]["expiresAt"] = json!("1970-01-01T00:00:00Z");
    settings.enter(&mail_key, &stored.to_string());
    let error = mail(&settings, "after-expiry", None);
    assert!(matches!(error, BridgeError::Usage(_)));
}
