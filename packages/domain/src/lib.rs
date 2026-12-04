//! The shared Taskies domain.
//!
//! Every app (web through WebAssembly, desktop and mobile through Tauri) and the server use
//! these types and rules, so a task behaves the same everywhere. The crate does no IO: callers
//! pass in the current time and new ids, and store the results themselves.

pub mod commands;
pub mod error;
pub mod filter;
pub mod model;
pub mod recurrence;
pub mod tree;
pub mod views;

pub use crate::commands::{
    FilterInput, NewLabel, NewProject, NewSection, NewTask, ProjectPatch, TaskPatch,
};
pub use crate::error::DomainError;
pub use crate::model::{
    Due, Label, Project, Recurrence, SavedFilter, Section, Task, Timestamp, ViewOptions,
};
pub use crate::recurrence::Preset;
pub use crate::tree::{Completion, Placement};
