//! Filters (issue #12): a query language close to Todoist's, with sorting, grouping and search.
//!
//! A run goes `parse` (text to `Filter`), `Context::new` (once per screen update), `select`
//! (ids per query), `sort` and `group`; `run` does the last three in one call. `print` turns a
//! `Filter` back into canonical text, and `check` lists names that match nothing so the UI can
//! warn without failing. See `docs/filters.md` for the language.
//!
//! Two rules hold for every query:
//!
//! - **Completed tasks.** A query that never names `completed` (anywhere, even under `!`) leaves
//!   completed tasks out, so `today` means the open tasks due today. `completed & today` or
//!   `today & (open | completed)` include them.
//! - **Time zone.** Due dates are floating local dates. Creation and change times are UTC
//!   milliseconds; `Clock::offset_minutes` maps them to the user's local date for
//!   `created before:` and similar.

mod ast;
pub(crate) mod context;
mod eval;
mod group;
mod parse;
mod print;
mod sort;
mod text;

#[cfg(test)]
pub(crate) mod fixtures;
#[cfg(test)]
mod tests;

pub use crate::filter::ast::{DateRef, Filter};
pub use crate::filter::context::{Clock, Context};
pub use crate::filter::eval::{Warning, WarningKind, check, matches, select};
pub use crate::filter::group::{Group, GroupBy, group};
pub use crate::filter::parse::{FilterError, MAX_DAYS, parse};
pub use crate::filter::print::print;
pub use crate::filter::sort::{Sort, SortKey, sort};
pub use crate::filter::text::{fold, search};

use crate::model::Task;

/// Selects, sorts and groups: one list of groups per query.
pub fn run(
    filters: &[Filter],
    tasks: &[Task],
    context: &Context,
    sorts: &[Sort],
    by: GroupBy,
) -> Vec<Vec<Group>> {
    crate::filter::eval::pick(filters, tasks, context)
        .into_iter()
        .map(|mut picked| {
            sort(&mut picked, sorts, context);
            group(&picked, by, context)
        })
        .collect()
}
