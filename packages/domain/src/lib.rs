//! The shared Taskies domain.
//!
//! Every app (web through WebAssembly, desktop and mobile through Tauri) and the server use
//! these types and rules, so a task behaves the same everywhere. The crate does no IO: callers
//! pass in the current time and new ids, and store the results themselves.

pub mod commands;
pub mod error;
pub mod filter;
pub mod model;
pub mod tree;
pub mod views;

pub use crate::commands::{NewLabel, NewProject, NewSection, NewTask, ProjectPatch, TaskPatch};
pub use crate::error::DomainError;
pub use crate::model::{Due, Label, Project, Section, Task, Timestamp};
pub use crate::tree::Placement;
