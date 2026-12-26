//! The MCP server on stdin and stdout: one JSON-RPC message per line (MCP's stdio transport).
//!
//! The bridge answers everything itself: the handshake and the tool list from `taskies-tools`,
//! and tool calls on the account's records, which it pulls through the sync API and keeps in
//! memory (`taskies-client`). For an account with end-to-end encryption it opens them with the data
//! key and seals every write, so the server only ever sees ciphertext. Nothing the client sends
//! goes to the server as it is.

use serde_json::Value;
use std::fmt;
use taskies_client::account::{self, Account};
use taskies_client::{BridgeError, BridgeResult};
use taskies_tools::rpc::{self, Access, Call, Outcome, Step};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::client::Server;
use crate::commands::advice;
use crate::profile::Store;

pub struct Bridge {
    store: Store,
    account: Account,
}

impl fmt::Debug for Bridge {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Bridge")
            .field("account", &self.account)
            .finish_non_exhaustive()
    }
}

impl Bridge {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            account: Account::default(),
        }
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
            Err(error) => Outcome::Refused(advice(&error)),
        };
        if let Outcome::Failed = outcome {
            tracing::error!(tool = %call.name, "mcp.tools.failed");
        }
        Some(rpc::answer(call, outcome))
    }

    /// Runs a tool for the signed-in account, after checking its vault against this device.
    async fn tool(&mut self, call: &Call) -> BridgeResult<Outcome> {
        let mut profile = self.store.load()?.ok_or(BridgeError::SignedOut)?;
        let server = Server::new(&profile.server)?;
        let checked = account::check(&server, &mut profile).await;
        if let Err(BridgeError::Locked) = checked {
            self.account = Account::default();
        }
        let (keys, newer) = checked?;
        if newer {
            self.store.save(&profile)?;
        }
        let (outcome, newer) = self.account.run(&server, &mut profile, keys, call).await?;
        if newer {
            self.store.save(&profile)?;
        }
        Ok(outcome)
    }
}
