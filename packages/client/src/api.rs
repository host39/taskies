//! What a client needs from the app it runs in.

use std::future::Future;

use http::Method;
use serde_json::Value;

use crate::error::{BridgeError, BridgeResult};

/// The API of one Taskies server, and the platform the client runs on.
pub trait Api: Sync {
    /// Sends `body` as JSON to `path` (`api/v1/sync`) with the bearer `token`. The account's
    /// session list shows the `agent` of a sign-in.
    fn send_as(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&Value>,
        agent: &str,
    ) -> impl Future<Output = BridgeResult<Answer>> + Send;

    /// The agent of every request but a sign-in.
    fn agent(&self) -> &str;

    /// The origin the person opens the server at (`https://tasks.example.com`), from this client's
    /// own configuration: a sign-in is made for it.
    fn origin(&self) -> &str;

    /// Milliseconds since 1970.
    fn now(&self) -> i64;

    /// Fills the bytes with cryptographic randomness.
    fn fill(&self, bytes: &mut [u8]);

    /// Runs a step that keeps a processor busy for up to seconds (Argon2id).
    fn compute<T: Send + 'static>(
        &self,
        step: impl FnOnce() -> T + Send + 'static,
    ) -> impl Future<Output = BridgeResult<T>> + Send {
        async move { Ok(step()) }
    }

    fn send(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&Value>,
    ) -> impl Future<Output = BridgeResult<Answer>> + Send {
        self.send_as(method, path, token, body, self.agent())
    }
}

/// An answer: the status and the JSON body (`Null` when empty or not JSON).
#[derive(Debug)]
pub struct Answer {
    pub status: u16,
    pub body: Value,
}

impl Answer {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// The API's error envelope as a [`BridgeError`]: `401` is an expired session.
    pub fn error(&self) -> BridgeError {
        if self.status == 401 && self.code() != Some("REAUTH_REQUIRED") {
            return BridgeError::Expired;
        }
        let message = self.body["error"]["message"]
            .as_str()
            .or_else(|| self.body["message"].as_str())
            .unwrap_or("no details")
            .to_owned();
        BridgeError::Server {
            status: self.status,
            message,
        }
    }

    /// The error code of the API's error envelope.
    pub fn code(&self) -> Option<&str> {
        self.body["error"]["code"]
            .as_str()
            .or_else(|| self.body["code"].as_str())
    }
}
