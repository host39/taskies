//! The tool service: loads the caller's records, runs a tool from `taskies-tools`, and writes
//! the changes back through the sync path.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use taskies_tools::{Output, Record as ToolRecord, Tool, tools};
use uuid::Uuid;

use crate::domains::sync::{Change, SyncService, Synced};
use crate::ports::clock::{Clock, IdSource};
use crate::shared::errors::{DomainError, DomainResult};

/// What every tool answers for a user with end-to-end encryption on (`docs/e2ee.md`).
pub const ENCRYPTED: &str = "Your data is end-to-end encrypted, so the server cannot read it. Use the local taskies-mcp bridge or the Taskies desktop app instead.";
/// Rule code of [`ENCRYPTED`].
pub const ENCRYPTED_CODE: &str = "END_TO_END_ENCRYPTED";

pub struct McpService {
    sync: Arc<SyncService>,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn IdSource>,
}

impl McpService {
    pub fn new(sync: Arc<SyncService>, clock: Arc<dyn Clock>, ids: Arc<dyn IdSource>) -> Self {
        Self { sync, clock, ids }
    }

    pub fn tools(&self) -> Vec<Tool> {
        tools()
    }

    /// The records of `user` as stored, for the local bridge's tool (`taskies_tools::rpc::SYNC`):
    /// with a vault, applies `push` and pulls after `cursor` like the sync API and returns the
    /// vault's key id with the answer; without one, `None`, and nothing is read or written (the
    /// server's own tools serve such accounts).
    pub async fn sync(
        &self,
        user: Uuid,
        cursor: i64,
        push: Vec<Change>,
    ) -> DomainResult<Option<(String, Synced)>> {
        let Some(kid) = self.sync.vault(user).await? else {
            return Ok(None);
        };
        let synced = self.sync.sync(user, cursor, push).await?;
        Ok(Some((kid, synced)))
    }

    /// Runs a tool for `user`. An unknown tool is `Ok(None)`, so the caller can answer with a
    /// protocol error; every other failure is a `DomainError` whose message the client can show.
    ///
    /// Fails with [`ENCRYPTED`] when end-to-end encryption is on: the records are ciphertext,
    /// and a tool must never write plaintext next to them.
    pub async fn call(
        &self,
        user: Uuid,
        name: &str,
        arguments: Value,
    ) -> DomainResult<Option<Output>> {
        if !tools().iter().any(|tool| tool.name == name) {
            return Ok(None);
        }
        let loaded = self.sync.load(user).await?;
        // Writes go out with the `seq` each record had when read, so a device's newer change
        // is noticed as in `docs/sync.md`.
        let mut seqs = HashMap::new();
        let records: Vec<ToolRecord> = loaded
            .into_iter()
            .map(|record| {
                let kind = record.kind.as_str().to_owned();
                if record.data.is_some() {
                    seqs.insert((kind.clone(), record.id.clone()), record.seq);
                }
                ToolRecord {
                    kind,
                    id: record.id,
                    data: record.data,
                }
            })
            .collect();
        if taskies_tools::encrypted(&records) || self.sync.vault(user).await?.is_some() {
            return Err(DomainError::business_rule(ENCRYPTED, ENCRYPTED_CODE));
        }
        let mut ids = || self.ids.next();
        let Some((output, puts)) =
            taskies_tools::call(&records, name, arguments, self.clock.now(), &mut ids)?
        else {
            return Ok(None);
        };
        if !puts.is_empty() {
            let changes = puts
                .into_iter()
                .map(|put| Change {
                    base: seqs.get(&(put.kind.clone(), put.id.clone())).copied(),
                    kind: put.kind,
                    id: put.id,
                    data: put.data,
                    updated_at: put.updated_at,
                })
                .collect();
            self.sync.write(user, changes).await?;
        }
        Ok(Some(output))
    }
}
