//! Password sign-in over OPAQUE (rsauth ADR-011), emailed codes and two-factor sign-in.
//! The password stays in this process. The server gets a blinded request and then a proof.

use std::fmt;

use http::Method;
use rsauth::base64url::{decode, encode};
use rsauth::opaque::{ClientError, Login, Registration};
use serde_json::json;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::api::{Answer, Api};
use crate::error::{BridgeError, BridgeResult};

/// `value` bound to the server at `origin`, so a sign-in works there only (rsauth ADR-027). rsauth's
/// own `bind_to_server` comes with random numbers that the plugin for Copilot cannot get.
pub fn bind_to_server(origin: &str, value: &str) -> String {
    encode(&Sha256::digest(format!("{origin}\n{value}")))
}

/// The session a sign-in opened.
pub struct Session {
    /// The rsauth session token.
    pub token: Zeroizing<String>,
    /// The account's id.
    pub account: String,
    /// The account waits for an administrator's approval, so it cannot sync yet.
    pub pending: bool,
}

impl fmt::Debug for Session {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Session")
            .field("pending", &self.pending)
            .finish_non_exhaustive()
    }
}

impl Session {
    /// Reads rsauth's sign-in answer.
    pub fn read(answer: &Answer) -> BridgeResult<Self> {
        let data = &answer.body["data"];
        let (Some(token), Some(account)) = (data["token"].as_str(), data["user"]["id"].as_str())
        else {
            return Err(BridgeError::Internal(
                "the sign-in answer has no session".into(),
            ));
        };
        Ok(Self {
            token: Zeroizing::new(token.to_owned()),
            account: account.to_owned(),
            pending: data["user"]["pending"].as_bool().unwrap_or_default(),
        })
    }
}

/// A finished password sign-in.
pub struct SignedIn {
    pub session: Session,
    /// OPAQUE's export key (64 bytes): the key of the vault's password slot (rsauth ADR-016).
    /// Never sent, logged or stored.
    pub export_key: Zeroizing<Vec<u8>>,
    /// The single-use grant to register the password again under the server's current OPAQUE
    /// setup (rsauth ADR-017), when the record is still under the previous one.
    pub rekey: Option<String>,
    /// This device's token: kept for the server and the username, also after signing out, and sent
    /// with the next sign-in, which strangers who guess passwords then cannot lock out.
    pub device: Option<String>,
}

impl fmt::Debug for SignedIn {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SignedIn")
            .field("session", &self.session)
            .field("has_rekey", &self.rekey.is_some())
            .finish_non_exhaustive()
    }
}

/// Signs in with `username` and `password`, sending `agent` as the user agent the account's
/// session list shows. `device` is the token of this device's last sign-in there.
pub async fn password(
    server: &impl Api,
    username: &str,
    password: &str,
    device: Option<&str>,
    agent: &str,
) -> BridgeResult<SignedIn> {
    password_with_code(server, username, password, device, agent, None).await
}

/// Like [`password`], with an authenticator or recovery code for the second step, if required.
pub async fn password_with_code(
    server: &impl Api,
    username: &str,
    password: &str,
    device: Option<&str>,
    agent: &str,
    second: Option<&str>,
) -> BridgeResult<SignedIn> {
    let secret = Zeroizing::new(password.to_owned());
    let (login, request) = stretch(server, move || Login::start(&secret)).await?;
    let body = json!({
        "username": username,
        "credentialRequest": encode(&request),
        "device": device,
    });
    let started = server
        .send_as(
            Method::POST,
            "api/auth/opaque/login/start",
            None,
            Some(&body),
            agent,
        )
        .await?;
    if started.code() == Some("INVALID_CREDENTIALS") {
        return Err(wrong());
    }
    if !started.ok() {
        return Err(started.error());
    }
    let data = &started.body["data"];
    let (Some(state), Some(response)) = (
        data["login"].as_str(),
        data["credentialResponse"].as_str().and_then(decode),
    ) else {
        return Err(BridgeError::Refused(
            "the sign-in answer is not an OPAQUE credential response".into(),
        ));
    };
    let secret = Zeroizing::new(password.to_owned());
    let finished = stretch(server, move || login.finish(&secret, &response)).await?;
    let body = json!({
        "login": state,
        "credentialFinalization": encode(&finished.finalization),
        "serverProof": bind_to_server(server.origin(), &encode(&finished.session_key)),
    });
    let answer = server
        .send_as(
            Method::POST,
            "api/auth/opaque/login/finish",
            None,
            Some(&body),
            agent,
        )
        .await?;
    if !answer.ok() {
        return Err(match answer.error() {
            // The password opened the server's record, so it is not that.
            BridgeError::Expired => BridgeError::Refused(format!(
                "it does not accept a sign-in made for {}. That has to be its AUTH_PUBLIC_URL",
                server.origin()
            )),
            other => other,
        });
    }
    Ok(SignedIn {
        session: complete(server, &answer, agent, second).await?,
        export_key: finished.export_key,
        rekey: answer.body["data"]["rekey"].as_str().map(str::to_owned),
        device: answer.body["data"]["device"].as_str().map(str::to_owned),
    })
}

/// Requests a sign-in code. The same answer covers an address without an account.
#[cfg(feature = "email")]
pub async fn request_email(server: &impl Api, email: &str, agent: &str) -> BridgeResult<()> {
    let body = json!({ "email": email.trim() });
    let answer = server
        .send_as(
            Method::POST,
            "api/auth/email/start",
            None,
            Some(&body),
            agent,
        )
        .await?;
    if answer.status != 202 {
        return Err(code_error(answer.status));
    }
    Ok(())
}

/// Checks the whole mailed code against the configured origin before sending its code part.
#[cfg(feature = "email")]
pub async fn email(
    server: &impl Api,
    email: &str,
    typed: &str,
    agent: &str,
    second: Option<&str>,
) -> BridgeResult<Session> {
    let code = rsauth::code_for_server(server.origin(), typed.trim()).ok_or_else(|| {
        BridgeError::Usage("Enter the complete code from the email for this server.".into())
    })?;
    let body = json!({ "email": email.trim(), "code": code });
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

/// A 202 is only a challenge. Keep the first answer for its device token and rekey grant.
async fn complete(
    server: &impl Api,
    answer: &Answer,
    agent: &str,
    second: Option<&str>,
) -> BridgeResult<Session> {
    match answer.status {
        200 => return Session::read(answer),
        202 => {}
        status => return Err(code_error(status)),
    }
    let data = &answer.body["data"];
    if data["status"] == "mfa_enrollment_required" {
        return Err(BridgeError::Usage(
            "Set up an authenticator in Taskies before signing in here.".into(),
        ));
    }
    let accepts_code = data["factors"].as_array().is_some_and(|factors| {
        factors
            .iter()
            .any(|factor| factor == "totp" || factor == "recovery_code")
    });
    if data["status"] != "mfa_required" || !accepts_code {
        return Err(BridgeError::Usage(
            "This sign-in needs a second factor this client cannot use.".into(),
        ));
    }
    let challenge = data["challenge"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| BridgeError::Refused("Missing two-factor challenge.".into()))?;
    let code = second
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .ok_or(BridgeError::SecondStep)?;
    let body = json!({ "challenge": challenge, "code": code });
    let verified = server
        .send_as(
            Method::POST,
            "api/auth/mfa/verify",
            None,
            Some(&body),
            agent,
        )
        .await?;
    if verified.status != 200 {
        return Err(code_error(verified.status));
    }
    Session::read(&verified)
}

/// A refused code is not an expired session. Don't echo a server's response in a tool result.
fn code_error(status: u16) -> BridgeError {
    let message = match status {
        401 => "The sign-in code was refused or expired. Sign in again with a fresh code.",
        429 => "Too many sign-in attempts. Wait before trying again.",
        _ => "This server did not accept code sign-in. Check the address and sign-in method.",
    };
    BridgeError::Usage(message.into())
}

/// [`password`], then, when the finish carried a rekey grant, registers the same password again
/// under the server's current setup right away ([`rekey`]). The sign-in stands either way: a
/// failed move is logged and tried again at the next sign-in. The new export key is not kept, so
/// a vault password slot reads stale afterwards: only for a client that does not use one.
pub async fn moving(
    server: &impl Api,
    username: &str,
    password: &str,
    device: Option<&str>,
    agent: &str,
) -> BridgeResult<SignedIn> {
    let signed = crate::signin::password(server, username, password, device, agent).await?;
    if let Some(grant) = &signed.rekey
        && let Err(error) = rekey(server, &signed.session.token, grant, password).await
    {
        tracing::warn!(error = %error, "client.opaque.rekey-failed");
    }
    Ok(signed)
}

/// Moves the account's password record to the server's current OPAQUE setup after a sign-in
/// under the previous one (rsauth ADR-017): registers the same password again with the sign-in's
/// session and its rekey `grant`, in two round trips. The new export key is dropped (and zeroed).
pub async fn rekey(
    server: &impl Api,
    token: &str,
    grant: &str,
    password: &str,
) -> BridgeResult<()> {
    let secret = Zeroizing::new(password.to_owned());
    let (registration, request) = stretch(server, move || Registration::start(&secret)).await?;
    let body = json!({ "rekey": grant, "registrationRequest": encode(&request) });
    let started = server
        .send(
            Method::POST,
            "api/auth/opaque/rekey/start",
            Some(token),
            Some(&body),
        )
        .await?;
    if !started.ok() {
        return Err(started.error());
    }
    let data = &started.body["data"];
    let (Some(state), Some(response)) = (
        data["registration"].as_str(),
        data["registrationResponse"].as_str().and_then(decode),
    ) else {
        return Err(BridgeError::Refused(
            "the rekey answer is not an OPAQUE registration response".into(),
        ));
    };
    let secret = Zeroizing::new(password.to_owned());
    let upload = stretch(server, move || registration.finish(&secret, &response))
        .await?
        .upload;
    let body = json!({ "registration": state, "registrationRecord": encode(&upload) });
    let finished = server
        .send(
            Method::POST,
            "api/auth/opaque/rekey/finish",
            Some(token),
            Some(&body),
        )
        .await?;
    if !finished.ok() {
        return Err(finished.error());
    }
    Ok(())
}

/// Ends the session on the server; a failure changes nothing here.
pub async fn sign_out(server: &impl Api, token: &str) {
    let _ = server
        .send(Method::POST, "api/auth/logout", Some(token), None)
        .await;
}

/// Runs a step of the OPAQUE client, which stretches the password with Argon2id.
async fn stretch<T: Send + 'static>(
    server: &impl Api,
    step: impl FnOnce() -> Result<T, ClientError> + Send + 'static,
) -> BridgeResult<T> {
    server.compute(step).await?.map_err(client)
}

fn wrong() -> BridgeError {
    BridgeError::Usage("Wrong username or password. If you still can’t sign in, use a known device, reset your password or ask an administrator.".into())
}

/// A failed OPAQUE client step: a wrong password, or a server answer that cannot be used.
fn client(error: ClientError) -> BridgeError {
    match error {
        ClientError::Rejected => wrong(),
        ClientError::Malformed => {
            BridgeError::Refused("the server's OPAQUE message is malformed".into())
        }
        _ => BridgeError::Internal("the OPAQUE client failed".into()),
    }
}
