//! Taskies as a Copilot plugin (`docs/copilot.md`): the tools of `taskies-tools` on the user's own
//! device, as WebAssembly in Copilot. It signs in to the user's server with a session of its own,
//! opens an encrypted account there, and seals every write.

#[cfg(target_arch = "wasm32")]
mod plugin;
pub mod session;

pub use crate::session::{Device, Session};
