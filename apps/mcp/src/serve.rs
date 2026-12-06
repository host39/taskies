//! The MCP server on stdin and stdout: one JSON-RPC message per line (MCP's stdio transport).
//!
//! Every message goes to the server's MCP endpoint (`POST /api/mcp`) unchanged, except tool
//! calls for an account with end-to-end encryption on this device: those run here, with the
//! same tools (`taskies-tools`), on the records the server's `encrypted_sync` tool returns,
//! decrypted in memory; the writes go back through the same tool, sealed. The server only ever
//! sees ciphertext, and cannot run the tools itself, as they read the tasks.

use hyper::Method;
use rsauth::vault::Keys;
use serde_json::{Value, json};
use taskies_tools::rpc::{self, Call, Outcome, Step};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::client::Server;
use crate::error::{BridgeError, BridgeResult};
use crate::profile::{Profile, Store};
use crate::records::{BATCH, Cache};
use crate::vault;

/// The start of the server's answer to a tool call for an encrypted account.
const ENCRYPTED: &str = "Your data is end-to-end encrypted";

pub struct Bridge {
    store: Store,
    cache: Option<Cache>,
}

impl Bridge {
    pub fn new(store: Store) -> Self {
        Self { store, cache: None }
    }

    /// Serves stdin until it closes.
    pub async fn run(mut self) -> BridgeResult<()> {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        let mut stdout = tokio::io::stdout();
        let io = |error: std::io::Error| BridgeError::Internal(error.to_string());
        while let Some(line) = lines.next_line().await.map_err(io)? {
            if line.trim().is_empty() {
                continue;
            }
            if let Some(answer) = self.line(&line).await {
                let mut text = answer.to_string();
                text.push('\n');
                stdout.write_all(text.as_bytes()).await.map_err(io)?;
                stdout.flush().await.map_err(io)?;
            }
        }
        Ok(())
    }

    /// The answer to one line, if any.
    pub async fn line(&mut self, line: &str) -> Option<Value> {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Some(rpc::unparsable());
        };
        match message {
            Value::Array(batch) => {
                let mut answers = Vec::new();
                for message in batch {
                    if let Some(answer) = self.message(message).await {
                        answers.push(answer);
                    }
                }
                (!answers.is_empty()).then_some(Value::Array(answers))
            }
            message => self.message(message).await,
        }
    }

    async fn message(&mut self, message: Value) -> Option<Value> {
        let profile = match self.store.load() {
            Ok(Some(profile)) => profile,
            // Signed out: answer the handshake here, so the client starts and every tool call
            // says how to sign in.
            Ok(None) => return local(message, BridgeError::SignedOut),
            Err(error) => return local(message, error),
        };
        let server = match Server::new(&profile.server) {
            Ok(server) => server,
            Err(error) => return local(message, error),
        };
        let step = rpc::handle(message.clone());
        if let Step::Call(call) = &step
            && call.name == rpc::SYNC
        {
            // The records as stored are the bridge's own business: a client could otherwise
            // delete or roll back encrypted records through it.
            return Some(rpc::answer(call.id.clone(), &call.name, Outcome::Unknown));
        }
        if !profile.encrypted() {
            // No vault known: the server answers everything, as it would without the bridge.
            return pass(&server, &profile, &message, step).await;
        }
        // An encrypted account: nothing the person or the model sends goes to the server, and
        // nothing the server writes reaches the model but the records' own content. The
        // handshake and the tool list come from the bridge.
        let call = match step {
            Step::Silent => return None,
            Step::Answer(answer) => return Some(answer),
            Step::Call(call) => call,
        };
        if profile.keys.is_none() {
            self.cache = None;
            return Some(refused(call, BridgeError::Locked));
        }
        let outcome = match self.tool(&server, &profile, &call).await {
            Ok(outcome) => outcome,
            Err(error) => Outcome::Refused(error.to_string()),
        };
        if let Outcome::Failed = outcome {
            tracing::error!(tool = %call.name, "mcp.tools.failed");
        }
        Some(rpc::answer(call.id, &call.name, outcome))
    }

    /// Runs a tool on the decrypted records and pushes its writes sealed.
    async fn tool(
        &mut self,
        server: &Server,
        profile: &Profile,
        call: &Call,
    ) -> BridgeResult<Outcome> {
        let export = profile.keys.as_deref().ok_or(BridgeError::Locked)?;
        let keys = Keys::import(export).map_err(|_| BridgeError::Locked)?;
        let kid = vault::kid(&keys);
        if self.cache.as_ref().is_none_or(|cache| cache.kid() != kid) {
            self.cache = Some(Cache::new(vault::record_key(&keys), kid));
        }
        let Some(cache) = self.cache.as_mut() else {
            return Err(BridgeError::Internal("no record cache".into()));
        };
        pull(server, profile, cache).await?;
        let skipped = cache.take_skipped();
        let records = cache.records();
        let now = jiff::Timestamp::now().as_millisecond();
        let mut ids = || uuid::Uuid::new_v4().to_string();
        let result =
            taskies_tools::call(&records, &call.name, call.arguments.clone(), now, &mut ids);
        let Ok(Some((mut output, puts))) = result else {
            return Ok(Outcome::from(
                result.map(|done| done.map(|(output, _)| output)),
            ));
        };
        let mut refused = Vec::new();
        for chunk in puts.chunks(BATCH) {
            let mut random = |bytes: &mut [u8]| {
                getrandom::fill(bytes).expect("the platform has a secure random generator");
            };
            let changes = cache.changes(chunk, &mut random)?;
            let body = json!({ "cursor": cache.cursor, "push": changes });
            let answer = exchange(server, profile, cache.kid(), &body).await?;
            let pushed = cache.settle(chunk, &answer)?;
            refused.extend(pushed.refused);
            if pushed.more {
                pull(server, profile, cache).await?;
            }
        }
        if !refused.is_empty() {
            output.text.push_str(&format!(
                "\n\nNot saved, because the server refused them (another device may have changed them first; read them again): {}",
                refused.join("; ")
            ));
        }
        if skipped > 0 {
            output.text.push_str(&format!(
                "\n\n{skipped} record(s) could not be decrypted and were left out."
            ));
        }
        Ok(Outcome::Done(output))
    }
}

/// Serves a message of an account without a vault: the server answers everything, as it would
/// without the bridge.
async fn pass(server: &Server, profile: &Profile, message: &Value, step: Step) -> Option<Value> {
    match step {
        Step::Call(call) => Some(match forward(server, profile, message).await {
            Ok(Some(answer)) if refused_encrypted(&answer) => refused(call, BridgeError::Locked),
            Ok(Some(answer)) => answer,
            Ok(None) => rpc::answer(call.id, &call.name, Outcome::Failed),
            Err(error) => refused(call, error),
        }),
        // A notification gets no answer, whatever the server says.
        Step::Silent => {
            if let Err(error) = forward(server, profile, message).await {
                tracing::warn!(error = %error, "mcp.forward.failed");
            }
            None
        }
        Step::Answer(_) => match forward(server, profile, message).await {
            Ok(answer) => answer,
            Err(error) => {
                tracing::warn!(error = %error, "mcp.forward.failed");
                local(message.clone(), error)
            }
        },
    }
}

/// The answer when the server cannot be asked: the handshake from here, an error for a call.
fn local(message: Value, error: BridgeError) -> Option<Value> {
    match rpc::handle(message) {
        Step::Silent => None,
        Step::Answer(answer) => Some(answer),
        Step::Call(call) => Some(refused(call, error)),
    }
}

fn refused(call: Call, error: BridgeError) -> Value {
    rpc::answer(call.id, &call.name, Outcome::Refused(error.to_string()))
}

/// True when the server refused a tool call because the account is encrypted.
fn refused_encrypted(answer: &Value) -> bool {
    answer["result"]["isError"] == true
        && answer["result"]["content"][0]["text"]
            .as_str()
            .is_some_and(|text| text.starts_with(ENCRYPTED))
}

/// The most pull rounds in one go: a million records at 1,000 a page.
const ROUNDS: usize = 1_000;

/// Pulls every record newer than the cache's cursor.
async fn pull(server: &Server, profile: &Profile, cache: &mut Cache) -> BridgeResult<()> {
    for _ in 0..ROUNDS {
        let before = cache.cursor;
        let body = json!({ "cursor": before });
        let answer = exchange(server, profile, cache.kid(), &body).await?;
        if !cache.pull(&answer)? {
            return Ok(());
        }
        if cache.cursor <= before {
            return Err(BridgeError::Refused(
                "the server's cursor did not move".into(),
            ));
        }
    }
    Err(BridgeError::Refused(
        "the server sent too many pages".into(),
    ))
}

/// Calls the server's `encrypted_sync` tool with `arguments` and returns its result, after
/// checking that the account is still encrypted with the key this device holds. A server that
/// reports another key, or none, gets nothing from this device.
async fn exchange(
    server: &Server,
    profile: &Profile,
    kid: &str,
    arguments: &Value,
) -> BridgeResult<Value> {
    let message = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": rpc::SYNC, "arguments": arguments },
    });
    let answer = forward(server, profile, &message)
        .await?
        .ok_or_else(|| BridgeError::Internal("the server sent no answer".into()))?;
    let result = &answer["result"];
    if result.is_null() || result["isError"] == true {
        let message = result["content"][0]["text"]
            .as_str()
            .or_else(|| answer["error"]["message"].as_str())
            .unwrap_or("the server refused the request")
            .to_owned();
        return Err(BridgeError::Refused(crate::records::brief(&message)));
    }
    let data = result["structuredContent"].clone();
    if data["kid"].as_str() != Some(kid) {
        return Err(BridgeError::KeyChanged);
    }
    Ok(data)
}

/// Sends a message to the server's MCP endpoint and returns its answer (`None` for `202`).
async fn forward(
    server: &Server,
    profile: &Profile,
    message: &Value,
) -> BridgeResult<Option<Value>> {
    let answer = server
        .send(Method::POST, "api/mcp", Some(&profile.token), Some(message))
        .await?;
    if answer.status == 202 {
        return Ok(None);
    }
    if !answer.ok() || answer.body.is_null() {
        return Err(answer.error());
    }
    Ok(Some(answer.body))
}
