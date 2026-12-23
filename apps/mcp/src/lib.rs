//! `taskies-mcp`: the MCP server of Taskies (`docs/mcp.md`), an app of its own beside the API.
//!
//! It runs the tools of `taskies-tools` on its own copy of an account's records, which it pulls
//! through the sync API like any other client, and writes back as sync changes (`taskies-client`).
//! Two transports:
//!
//! - **stdio** (`serve`), started by an AI client on the person's device. For an account with
//!   end-to-end encryption (`docs/e2ee.md`) it unlocks the rsauth key vault there, decrypts the
//!   records in memory, and seals every write before it leaves, so the server keeps seeing
//!   ciphertext only.
//! - **HTTP** (`http`), hosted on any machine for many people at once. It is its own OAuth
//!   authorization server: its sign-in page signs in to the API over OPAQUE or at the API's
//!   OpenID Connect provider and unlocks the vault, and the data keys stay in memory.

pub mod client;
pub mod commands;
pub mod http;
pub mod oauth;
pub mod oidc;
pub mod pages;
pub mod profile;
pub mod serve;

pub use crate::profile::Store;
pub use crate::serve::Bridge;
pub use taskies_client::{BridgeError, BridgeResult, Profile};
