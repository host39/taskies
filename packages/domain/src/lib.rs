//! The shared Taskies domain.
//!
//! Every app (web through WebAssembly, desktop and mobile through Tauri) and the server use
//! these types and rules, so a task behaves the same everywhere. The crate does no IO: callers
//! pass in the current time and new ids, and store the results themselves.

#![warn(clippy::string_slice, clippy::disallowed_methods)]

pub mod attachment;
pub mod board;
pub mod calendar;
pub mod commands;
pub mod defaults;
pub mod deletion;
pub mod error;
pub mod filter;
pub mod habits;
pub mod list_import;
pub mod model;
pub mod quickadd;
pub mod recurrence;
pub mod reminders;
pub mod sync;
pub mod time;
pub mod tree;
pub mod views;

pub use crate::commands::{
    FilterInput, NewLabel, NewProject, NewSection, NewTask, ProjectPatch, TaskPatch,
};
pub use crate::defaults::TaskDefaults;
pub use crate::error::DomainError;
pub use crate::model::{
    Account, AccountKind, Attachment, BoardOptions, Columns, Due, Label, Layout, Link, LinkApp,
    Project, Recurrence, Reminder, ReminderMode, SavedFilter, Section, Task, TimeEntry, Timestamp,
    ViewOptions,
};
pub use crate::recurrence::Preset;
pub use crate::tree::{Completion, Placement};
