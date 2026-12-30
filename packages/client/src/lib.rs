//! What the Rust clients of the Taskies API share (`docs/mcp.md`): `taskies-mcp` and the Copilot
//! plugin (`apps/copilot`). They sign in, unlock the account's vault, pull its records, run a tool
//! of `taskies-tools` on them, and push the writes back, sealed when the account is encrypted.
//!
//! No IO: the network, the clock and randomness come from the app's [`Api`].

pub mod account;
pub mod api;
pub mod error;
pub mod lists;
pub mod records;
pub mod signin;
pub mod sync;
pub mod vault;

pub use crate::account::{Account, Profile};
pub use crate::api::{Answer, Api};
pub use crate::error::{BridgeError, BridgeResult};
pub use rsauth::vault::Memory;

#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod support;
