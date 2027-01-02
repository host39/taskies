//! The MCP tools of Taskies (`docs/mcp.md`): the tools an AI client uses to read and manage a
//! user's tasks, and MCP's JSON-RPC messages, defined once for every app that serves them.
//!
//! `taskies-mcp` and the Copilot plugin pull records through the sync API. The in-app AI
//! helper uses workspace records. Callers pass the records, clock and ID source to [`call`]
//! and apply the returned [`Put`]s. Task rules come from `taskies-domain`.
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
