//! The MCP tool layer: the tools an AI client uses to read and manage a user's tasks, defined
//! once here so the server endpoint (and later the desktop MCP) only carry the protocol.
//!
//! Tools work on the caller's records through [`crate::SyncService`], so every write gets a
//! `seq` and syncs to devices. Task rules come from `taskies-domain`; nothing is reimplemented.

mod args;
mod service;
mod specs;
mod view;

#[cfg(test)]
mod tests;

pub use crate::domains::mcp::service::{ENCRYPTED, ENCRYPTED_CODE, McpService, ToolOutput};
pub use crate::domains::mcp::specs::{Tool, tools};
