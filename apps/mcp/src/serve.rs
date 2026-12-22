//! The MCP server on stdin and stdout: one JSON-RPC message per line (MCP's stdio transport).
//!
//! The bridge answers everything itself: the handshake and the tool list from `taskies-tools`,
//! and tool calls on the account's records, which it pulls through the sync API and keeps in
//! memory (`crate::sync`). For an account with end-to-end encryption it opens them with the data
//! key and seals every write, so the server only ever sees ciphertext. Nothing the client sends
//! goes to the server as it is.

use rsauth::vault::{Keys, Standing};
use serde_json::Value;
use taskies_tools::rpc::{self, Access, Call, Outcome, Step};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::client::Server;
use crate::error::{BridgeError, BridgeResult};
use crate::profile::{Profile, Store};
use crate::records::Cache;
use crate::sync;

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
        Some(rpc::answer(call, outcome))
    }

    /// Runs a tool for the signed-in account, after checking its vault against this device.
    async fn tool(&mut self, call: &Call) -> BridgeResult<Outcome> {
        let mut profile = self.store.load()?.ok_or(BridgeError::SignedOut)?;
        let held = profile.held()?;
        // A locked device answers without asking the server.
        if held.is_none() && profile.encrypted() {
            self.held = None;
            return Err(BridgeError::Locked);
        }
        let server = Server::new(&profile.server)?;
        let header = sync::vault(&server, &profile.token).await?;
        let standing = sync::standing(
            &server,
            &profile.token,
            held.as_ref(),
            profile.epoch,
            header.as_ref(),
        )
        .await?;
        let keys = match (standing, held) {
            (Standing::Off, _) => None,
            (Standing::Unlocked, Some(keys)) => Some(keys),
            // The key was replaced on another device, or this one never unlocked.
            (_, Some(_)) => return Err(BridgeError::KeyChanged),
            (_, None) => return Err(BridgeError::Locked),
        };
        if let Some(header) = header.filter(|header| header.epoch > profile.epoch) {
            profile.epoch = header.epoch;
            self.store.save(&profile)?;
        }
        let cache = self.cache(&server, &profile, keys).await?;
        sync::run(&server, &profile.token, cache, call).await
    }

    /// The cache for `profile` and its account's key, a new one when either changed.
    async fn cache(
        &mut self,
        server: &Server,
        profile: &Profile,
        keys: Option<Keys>,
    ) -> BridgeResult<&mut Cache> {
        let kid = keys.as_ref().map(|keys| keys.kid().to_string());
        let held = match self.held.take().filter(|held| {
            held.server == profile.server && held.token == profile.token && held.cache.kid() == kid
        }) {
            Some(held) => held,
            None => Held {
                server: profile.server.clone(),
                token: profile.token.clone(),
                cache: match keys {
                    Some(keys) => sync::sealed(server, &profile.token, keys).await?,
                    None => Cache::plain(),
                },
            },
        };
        Ok(&mut self.held.insert(held).cache)
    }
}
