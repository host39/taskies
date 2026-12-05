//! The MCP tools for the server: the tools themselves and their protocol live in
//! `taskies-tools`, so the desktop app runs the same ones on its local records.
//!
//! [`McpService`] loads the caller's records through [`crate::SyncService`], runs a tool, and
//! writes its changes back, so every write gets a `seq` and syncs to devices.

mod service;

#[cfg(test)]
mod tests;

pub use crate::domains::mcp::service::{ENCRYPTED, ENCRYPTED_CODE, McpService};
pub use taskies_tools::{Output as ToolOutput, Tool, tools};
