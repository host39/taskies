//! Sync plans for one calendar (`docs/sync.md`, "CalDAV"): pure functions from the stored
//! state and what the server said to what to fetch, store, delete and upload. The caller
//! does the HTTP and keeps `SyncState` in the account's `state`.

mod pull;
mod push;
mod state;

#[cfg(test)]
mod tests;

pub use crate::sync::pull::{ItemError, Pull, Pulled, merge, plan_listing, plan_sync};
pub use crate::sync::push::{DavRequest, Method, Outgoing, Push, Resolved, confirm, push, resolve};
pub use crate::sync::state::{SyncItem, SyncState};
