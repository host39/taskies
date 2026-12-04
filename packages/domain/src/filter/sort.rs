//! Sorting matched tasks.

use std::cmp::Ordering;

use jiff::civil::{Date, Time};
use serde::{Deserialize, Serialize};

use crate::filter::context::Context;
use crate::filter::text::fold;
use crate::model::Task;

/// What to sort by.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum SortKey {
    /// Due date, then time; timed tasks before all-day ones on the same day. Undated tasks
    /// come last in both directions.
    Due,
    /// p1 first when ascending.
    Priority,
    /// Case- and accent-insensitive.
    Title,
    Created,
    Modified,
    /// The project's position in the sidebar.
    Project,
    /// The manual (drag) order.
    Order,
    /// Time spent, subtasks included.
    Spent,
    /// The time estimate. Tasks without one come last in both directions.
    Estimate,
}

/// One sort level. A list of them sorts by the first, then the next on ties; remaining ties
/// fall back to manual order, then id.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Sort {
    pub key: SortKey,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    #[serde(default)]
    pub descending: bool,
}

impl Sort {
    pub fn ascending(key: SortKey) -> Self {
        Self {
            key,
            descending: false,
        }
    }

    pub fn descending(key: SortKey) -> Self {
        Self {
            key,
            descending: true,
        }
    }
}

struct Keyed<'t> {
    task: &'t Task,
    title: String,
    project: usize,
    spent: i64,
}

fn due(task: &Task) -> Option<(Date, Time)> {
    task.due
        .map(|due| (due.date, due.time.unwrap_or(Time::MAX)))
}

fn compare(a: &Keyed, b: &Keyed, sort: Sort) -> Ordering {
    let order = match sort.key {
        SortKey::Due => match (due(a.task), due(b.task)) {
            (Some(left), Some(right)) => left.cmp(&right),
            // Undated last, whatever the direction.
            (Some(_), None) => return Ordering::Less,
            (None, Some(_)) => return Ordering::Greater,
            (None, None) => Ordering::Equal,
        },
        SortKey::Priority => a.task.priority.cmp(&b.task.priority),
        SortKey::Title => a.title.cmp(&b.title),
        SortKey::Created => a.task.created_at.cmp(&b.task.created_at),
        SortKey::Modified => a.task.updated_at.cmp(&b.task.updated_at),
        SortKey::Project => a.project.cmp(&b.project),
        SortKey::Order => a.task.order.total_cmp(&b.task.order),
        SortKey::Spent => a.spent.cmp(&b.spent),
        SortKey::Estimate => match (a.task.estimate_minutes, b.task.estimate_minutes) {
            (Some(left), Some(right)) => left.cmp(&right),
            (Some(_), None) => return Ordering::Less,
            (None, Some(_)) => return Ordering::Greater,
            (None, None) => Ordering::Equal,
        },
    };
    if sort.descending {
        order.reverse()
    } else {
        order
    }
}

/// Sorts tasks in place by `sorts`, then manual order, then id.
pub fn sort(tasks: &mut [&Task], sorts: &[Sort], context: &Context) {
    let titles = sorts.iter().any(|sort| sort.key == SortKey::Title);
    let mut keyed: Vec<Keyed> = tasks
        .iter()
        .map(|task| Keyed {
            task,
            title: if titles {
                fold(&task.title)
            } else {
                String::new()
            },
            project: context
                .project(&task.project_id)
                .map_or(usize::MAX, |(_, rank)| rank),
            spent: context.spent(&task.id),
        })
        .collect();
    keyed.sort_by(|a, b| {
        sorts
            .iter()
            .fold(Ordering::Equal, |order, sort| {
                order.then_with(|| compare(a, b, *sort))
            })
            .then_with(|| a.task.order.total_cmp(&b.task.order))
            .then_with(|| a.task.id.cmp(&b.task.id))
    });
    for (slot, item) in tasks.iter_mut().zip(keyed) {
        *slot = item.task;
    }
}
