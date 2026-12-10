//! `taskies-mcp`: the MCP server of Taskies (`docs/mcp.md`), an app of its own beside the API.
//!
//! It runs the tools of `taskies-tools` on its own copy of an account's records, which it pulls
//! through the sync API like any other client, and writes back as sync changes. Two transports:
//!
//! - **stdio** (`serve`), started by an AI client on the person's device. For an account with
//!   end-to-end encryption (`docs/e2ee.md`) it unlocks the rsauth key vault there, decrypts the
//!   records in memory, and seals every write before it leaves, so the server keeps seeing
//!   ciphertext only.
//! - **HTTP** (`http`), hosted beside the API for AI clients that need a URL, with each caller's
//!   session token. It cannot read an account with end-to-end encryption.

pub mod client;
pub mod commands;
pub mod error;
pub mod http;
pub mod profile;
pub mod records;
pub mod serve;
pub mod sync;
pub mod vault;

pub use crate::error::{BridgeError, BridgeResult};
pub use crate::profile::{Profile, Store};
pub use crate::serve::Bridge;
