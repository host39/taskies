use http::Method;
pub use rsauth::contracts::EmailDeviceResponse as KnownEmailDevice;
use rsauth::contracts::{EmailStartRequest, EmailStartResponse};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::signin::{Session, code_error, complete};
use crate::{Api, BridgeError, BridgeResult};

#[derive(Deserialize, Serialize)]
pub struct EmailRequest {
    handle: String,
    expires_at: i64,
}

impl std::fmt::Debug for EmailRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("EmailRequest")
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

impl EmailRequest {
    pub fn current(&self, now: i64) -> bool {
        now < self.expires_at
    }
}

/// Requests a sign-in code. An earlier mail remains usable if a resend is rate-limited.
pub async fn request_email(
    server: &impl Api,
    email: &str,
    device: Option<&KnownEmailDevice>,
    proof: Option<&str>,
    agent: &str,
) -> BridgeResult<EmailRequest> {
    let setup = server
        .send(Method::GET, "api/auth/setup", None, None)
        .await?;
    if !setup.ok() {
        return Err(code_error(setup.status));
    }
    let captcha = match setup.body["data"]["emailCaptcha"].as_bool() {
        Some(true) => Some(browser_proof(server.origin(), proof)?),
        Some(false) => None,
        None => return Err(BridgeError::Tampered),
    };
    let body = json!(EmailStartRequest {
        email: email.trim().to_owned(),
        captcha,
        device: device
            .filter(|device| device.expires_at.as_millisecond() > server.now())
            .map(|device| device.device.clone()),
    });
    let answer = server
        .send_as(
            Method::POST,
            "api/auth/email/start",
            None,
            Some(&body),
            agent,
        )
        .await?;
    if answer.code() == Some("INVALID_CAPTCHA") {
        return Err(BridgeError::Usage(
            "The verification expired or was already used. Complete a fresh verification and request another code.".into(),
        ));
    }
    if answer.status != 202 {
        return Err(code_error(answer.status));
    }
    let started: EmailStartResponse =
        serde_json::from_value(answer.body["data"].clone()).map_err(|_| BridgeError::Tampered)?;
    let lifetime = i64::try_from(started.expires_in_secs).map_err(|_| BridgeError::Tampered)?;
    Ok(EmailRequest {
        handle: started.request,
        expires_at: server.now().saturating_add(lifetime.saturating_mul(1_000)),
    })
}

/// Checks the whole mailed code against the configured origin before sending its code part.
pub async fn email(
    server: &impl Api,
    email: &str,
    typed: &str,
    request: &EmailRequest,
    agent: &str,
    second: Option<&str>,
) -> BridgeResult<Session> {
    let code = rsauth::code_for_server(server.origin(), typed.trim())
        .map_err(|error| BridgeError::Usage(error.to_string()))?
        .ok_or_else(|| {
            BridgeError::Usage("Enter the complete code from the email for this server.".into())
        })?;
    if !request.current(server.now()) {
        return Err(BridgeError::Usage(
            "The email request expired. Request a fresh code.".into(),
        ));
    }
    let body = json!({ "email": email.trim(), "code": code, "request": request.handle });
    let answer = server
        .send_as(
            Method::POST,
            "api/auth/email/verify",
            None,
            Some(&body),
            agent,
        )
        .await?;
    complete(server, &answer, agent, second).await
}

/// Gets the separate mail allowance for a device that has already signed in.
pub async fn known_email_device(
    server: &impl Api,
    session: &Session,
) -> BridgeResult<KnownEmailDevice> {
    let answer = server
        .send(
            Method::POST,
            "api/auth/email/device",
            Some(&session.token),
            None,
        )
        .await?;
    if !answer.ok() {
        return Err(answer.error());
    }
    serde_json::from_value(answer.body["data"].clone()).map_err(|_| BridgeError::Tampered)
}

fn browser_proof(origin: &str, proof: Option<&str>) -> BridgeResult<String> {
    proof.map(str::trim).filter(|proof| !proof.is_empty()).map(str::to_owned).ok_or_else(|| {
        BridgeError::Usage(format!(
            "Open {origin}/auth/captcha in your browser and choose Verify. If your Taskies web app is hosted separately, open its Verify for Copilot page and enter this Taskies server address. Paste the result in CAPTCHA Response and enter SEND in Email Code again."
        ))
    })
}
