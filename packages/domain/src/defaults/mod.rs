//! Task defaults (issue #8), following Tasks.org's "Task defaults" settings: what a new task
//! starts with when the user does not say otherwise. See `docs/defaults.md`.
//!
//! `TaskDefaults` is stored globally (in the app settings) and optionally on each project;
//! `resolve` combines them with the view's `Context`, the quick-add syntax and the values the
//! user typed. Nothing here depends on a sync backend yet: when backends arrive (#4), a backend
//! that cannot store a field (priorities, start dates) will drop it after `resolve`.

mod model;
mod resolve;

#[cfg(test)]
mod tests;

pub(crate) use crate::defaults::model::plus;
pub use crate::defaults::model::{
    DueDefault, MAX_DAYS, RepeatDefault, StartDefault, TaskDefaults, TimeDefault,
};
pub use crate::defaults::resolve::{Catalog, Context, Layers, Typed, resolve};
