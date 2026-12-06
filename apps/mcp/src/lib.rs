//! `taskies-mcp`: a local MCP server for Taskies (`docs/mcp.md`, "Local Bridge").
//!
//! An AI client starts it on the person's device. For an account with end-to-end encryption
//! (`docs/e2ee.md`) it unlocks the rsauth key vault there, runs the same tools as the server
//! (`taskies-tools`) on records it pulls through the sync API and decrypts in memory, and seals
//! every write before it leaves, so the server keeps seeing ciphertext only. For an account
//! without encryption it passes tool calls to the server's MCP endpoint.

pub mod client;
pub mod commands;
pub mod error;
pub mod profile;
pub mod records;
pub mod serve;
pub mod vault;

pub use crate::error::{BridgeError, BridgeResult};
pub use crate::profile::{Profile, Store};
pub use crate::serve::Bridge;
