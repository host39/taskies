//! The MCP server on stdin and stdout: one JSON-RPC message per line (MCP's stdio transport).
//!
//! The bridge answers everything itself: the handshake and the tool list from `taskies-tools`,
//! and tool calls on the account's records, which it pulls through the sync API and keeps in
//! memory (`crate::sync`). For an account with end-to-end encryption it opens them with the data
//! key and seals every write, so the server only ever sees ciphertext. Nothing the client sends
//! goes to the server as it is.

use rsauth::vault::Keys;
use serde_json::Value;
use taskies_tools::rpc::{self, Access, Call, Outcome, Step};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::client::Server;
use crate::error::{BridgeError, BridgeResult};
use crate::profile::{Profile, Store};
use crate::records::Cache;
use crate::{sync, vault};

/// The records of one account: the server, the session and the key id they were pulled with.
struct Held {
    server: String,
    token: String,
    cache: Cache,
}

pub struct Bridge {
    store: Store,
    held: Option<Held>,
}

impl Bridge {
    pub fn new(store: Store) -> Self {
        Self { store, held: None }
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
        let call = match rpc::handle(message, Access::Full) {
            Step::Silent => return None,
            Step::Answer(answer) => return Some(answer),
            Step::Call(call) => call,
        };
        let outcome = match self.tool(&call).await {
            Ok(outcome) => outcome,
            Err(error) => Outcome::Refused(error.to_string()),
        };
        if let Outcome::Failed = outcome {
            tracing::error!(tool = %call.name, "mcp.tools.failed");
        }
        Some(rpc::answer(call.id, &call.name, outcome))
    }

    /// Runs a tool for the signed-in account, after checking its vault against this device.
    async fn tool(&mut self, call: &Call) -> BridgeResult<Outcome> {
        let profile = self.store.load()?.ok_or(BridgeError::SignedOut)?;
        // A locked device answers without asking the server.
        let keys = match (&profile.keys, profile.encrypted()) {
            (Some(export), true) => {
                Some(Keys::import(export.as_str()).map_err(|_| BridgeError::Locked)?)
            }
            (None, true) => {
                self.held = None;
                return Err(BridgeError::Locked);
            }
            (_, false) => None,
        };
        let server = Server::new(&profile.server)?;
        let kid = sync::vault(&server, &profile.token).await?;
        let cache = match (keys, kid) {
            // Only a device that holds the key can turn encryption off or change the key: a
            // server that reports another key, or none, gets nothing from this device.
            (Some(keys), kid) => {
                let mine = vault::kid(&keys);
                if kid.as_deref() != Some(mine.as_str()) {
                    return Err(BridgeError::KeyChanged);
                }
                self.cache(&profile, Some(mine), || {
                    Cache::sealed(vault::record_key(&keys), vault::kid(&keys))
                })
            }
            // The account has a vault this device never unlocked.
            (None, Some(_)) => return Err(BridgeError::Locked),
            (None, None) => self.cache(&profile, None, Cache::plain),
        };
        sync::run(&server, &profile.token, cache, call).await
    }

    /// The cache for `profile` and `kid`, a new one when either changed.
    fn cache(
        &mut self,
        profile: &Profile,
        kid: Option<String>,
        new: impl FnOnce() -> Cache,
    ) -> &mut Cache {
        let same = self.held.as_ref().is_some_and(|held| {
            held.server == profile.server
                && held.token == profile.token
                && held.cache.kid() == kid.as_deref()
        });
        if !same {
            self.held = None;
        }
        let held = self.held.get_or_insert_with(|| Held {
            server: profile.server.clone(),
            token: profile.token.clone(),
            cache: new(),
        });
        &mut held.cache
    }
}
