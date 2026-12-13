//! EteSync for Taskies, without the network (`docs/sync.md`, "EteSync").
//!
//! EteSync stores everything end-to-end encrypted with the Etebase protocol: an account key under
//! the password, a key per collection under the account key, and a key per item derived from its
//! collection's. Task lists are collections of type `etebase.vtodo`, and each task is an item
//! whose content is a `VTODO` (the same iCalendar text CalDAV holds, read and written with
//! `taskies-caldav`). This crate does the cryptography and the MessagePack bodies; the caller does
//! every HTTP request and passes randomness in.

pub mod account;
pub mod collection;
pub mod crypto;
pub mod error;
pub mod item;
pub mod sodium;
mod wire;

#[cfg(test)]
mod tests;

pub use crate::error::EtesyncError;
