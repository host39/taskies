//! The module's exports, and the platform it runs on: Copilot's plugin host.

use std::cell::RefCell;
use std::future::poll_fn;
use std::task::Poll;

use copilot_plugin::{
    HttpRequest, Plugin, address, fetch, now, plugin, random, read, read_secret, write,
    write_secret,
};
use http::Method;
use serde_json::Value;
use taskies_client::{Answer, Api, BridgeError, BridgeResult};
use taskies_tools::rpc::{Call, Outcome, RECORD_NOTICE};

use crate::session::{AGENT, Device, Session, advice, origin};

thread_local! {
    /// `None` while a call uses it: calls run one after another.
    static SESSION: RefCell<Option<Session>> = RefCell::new(Some(Session::default()));
}

/// Gives the session back, also when the call is cancelled.
struct Held(Option<Session>);

impl Held {
    async fn take() -> Self {
        poll_fn(|_| match SESSION.take() {
            Some(session) => Poll::Ready(Self(Some(session))),
            None => Poll::Pending,
        })
        .await
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        SESSION.set(self.0.take());
    }
}

struct Taskies;

impl Plugin for Taskies {
    const TOOLS: &'static str = include_str!(concat!(env!("OUT_DIR"), "/tools.json"));

    async fn call(name: String, arguments: Value) -> Result<String, String> {
        let tools = taskies_tools::tools();
        let known = tools.iter().find(|tool| tool.name == name);
        if !known.is_some_and(|tool| tool.read_only || !cfg!(feature = "read-only")) {
            return Err("There is no such tool.".to_owned());
        }
        let address = address()
            .await?
            .ok_or("Ask the user to enter the address of their Taskies in Copilot's settings.")?;
        let base = address.trim_end_matches('/').to_owned();
        let call = Call {
            id: Value::Null,
            name,
            arguments,
            resource: None,
        };
        let mut held = Held::take().await;
        let session = held.0.get_or_insert_default();
        let server = Server {
            base: &base,
            origin: origin(&base),
        };
        let outcome = session.call(&Browser, &server, &base, &call).await;
        match outcome {
            Ok(Outcome::Done(output)) => Ok(format!("{}\n{RECORD_NOTICE}", output.text)),
            Ok(Outcome::Refused(why)) => Err(why),
            Ok(Outcome::Unknown) => Err("There is no such tool.".to_owned()),
            Ok(Outcome::Failed) => Err("The tool failed. Try again later.".to_owned()),
            Err(error) => Err(advice(&error)),
        }
    }
}

plugin!(Taskies);

struct Browser;

impl Device for Browser {
    async fn secret(&self, key: &str) -> BridgeResult<Option<String>> {
        read_secret(key).await.map_err(BridgeError::Store)
    }

    async fn keep(&self, key: &str, value: Option<&str>) -> BridgeResult<()> {
        write_secret(key, value).await.map_err(BridgeError::Store)
    }

    async fn read(&self, key: &str) -> BridgeResult<Option<String>> {
        read(key).await.map_err(BridgeError::Store)
    }

    async fn write(&self, key: &str, value: &str) -> BridgeResult<()> {
        write(key, Some(value)).await.map_err(BridgeError::Store)
    }
}

/// The Taskies server at a base address without a slash at its end, and that address's origin.
struct Server<'a> {
    base: &'a str,
    origin: String,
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
        let url = format!("{}/{path}", self.base);
        let body = body.map(Value::to_string);
        let authorization = token.map(|token| format!("Bearer {token}"));
        // A page cannot set its `User-Agent`.
        let mut headers = vec![("accept", "application/json"), ("x-client-name", agent)];
        if body.is_some() {
            headers.push(("content-type", "application/json"));
        }
        if let Some(authorization) = &authorization {
            headers.push(("authorization", authorization));
        }
        let response = fetch(HttpRequest {
            method: method.as_str(),
            url: &url,
            headers: &headers,
            body: body.as_deref().map(str::as_bytes),
        })
        .await
        .map_err(BridgeError::Network)?;
        Ok(Answer {
            status: response.status,
            body: serde_json::from_slice(&response.body).unwrap_or(Value::Null),
        })
    }

    fn agent(&self) -> &str {
        AGENT
    }

    fn origin(&self) -> &str {
        &self.origin
    }

    fn now(&self) -> i64 {
        now().try_into().unwrap_or_default()
    }

    fn fill(&self, bytes: &mut [u8]) {
        fill(bytes);
    }
}

fn fill(bytes: &mut [u8]) {
    for chunk in bytes.chunks_mut(32) {
        chunk.copy_from_slice(&random::<32>()[..chunk.len()]);
    }
}

/// The randomness of rsauth's OPAQUE client.
fn legacy(bytes: &mut [u8]) -> Result<(), getrandom_legacy::Error> {
    fill(bytes);
    Ok(())
}

getrandom_legacy::register_custom_getrandom!(legacy);
