//! The MCP tools of Taskies (`docs/mcp.md`): the tools an AI client uses to read and manage a
//! user's tasks, and MCP's JSON-RPC messages, defined once for every app that serves them.
//!
//! Pure Rust and no IO: the caller holds the records (`taskies-mcp` pulls them through the sync
//! API, the desktop app reads its local store), passes them with the clock and an id source to
//! [`call`], and stores the [`Put`]s it gets back. Task rules come from `taskies-domain`; nothing is
//! reimplemented.
//!
//! - [`call`] runs a tool; [`tools`] lists them with their input schemas.
//! - [`rpc`] answers JSON-RPC messages and leaves the tool run to the caller.

mod args;
mod call;
mod data;
mod error;
mod organize;
mod record;
pub mod rpc;
mod specs;
mod view;

#[cfg(test)]
mod tests;

pub use crate::call::{Output, call, call_synced};
pub use crate::error::ToolError;
pub use crate::record::{Put, Record};
pub use crate::specs::{Tool, tools};
