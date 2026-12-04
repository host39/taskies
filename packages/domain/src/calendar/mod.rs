//! The calendar (issue #3): tasks laid out by day for the week, month and year views.
//!
//! `days` lists what each day of a range shows, `counts` only how many (the year view's heat
//! map), and `week`, `month` and `year` give the ranges the views cover. A recurring task shows
//! on its due date and on every later date it falls due (`crate::recurrence::occurrences`), as
//! if each occurrence were completed on time. Only the due date is the real task: the other
//! dates are projected, read-only markers that open the same task. `reschedule` moves a task
//! dropped on another day.

#[cfg(test)]
mod tests;

use std::collections::HashSet;

use jiff::ToSpan;
use jiff::civil::{Date, Time, Weekday};
use serde::{Deserialize, Serialize};

use crate::commands::TaskPatch;
use crate::error::DomainError;
use crate::filter::context::epoch_days;
use crate::model::{Due, NO_PRIORITY, Task, Timestamp};
use crate::recurrence::occurrences;

/// Which tasks the calendar shows. Empty lists mean every project and every label.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(export, rename = "CalendarOptions")
)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    /// Completed tasks too, on their due date.
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    #[serde(default)]
    pub completed: bool,
    /// Only tasks in these projects.
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    #[serde(default)]
    pub projects: Vec<String>,
    /// Only tasks with at least one of these label ids.
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    #[serde(default)]
    pub labels: Vec<String>,
    /// Only tasks of this priority or higher (1 is the highest; 4 or absent shows every task).
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub priority: Option<u8>,
}

impl Options {
    fn keeps(&self, task: &Task, projects: &HashSet<&str>, labels: &HashSet<&str>) -> bool {
        (self.completed || !task.is_completed())
            && (projects.is_empty() || projects.contains(task.project_id.as_str()))
            && (labels.is_empty() || task.labels.iter().any(|id| labels.contains(id.as_str())))
            && task.priority <= self.priority.unwrap_or(NO_PRIORITY)
    }
}

/// A task on one day of the calendar.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(export, rename = "CalendarEntry")
)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// The task's id; a projected entry opens the same task.
    pub id: String,
    /// `YYYY-MM-DD`.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub date: Date,
    /// `HH:MM:SS`, or absent for an all-day entry.
    #[cfg_attr(feature = "ts", ts(type = "string | null"))]
    pub time: Option<Time>,
    /// A later occurrence of a recurring task, not its stored due date: read-only, and not
    /// draggable.
    pub projected: bool,
    /// An open task whose due date is before today.
    pub overdue: bool,
    pub completed: bool,
}

/// One day of the calendar and its entries: all-day first, then by time, priority and order.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "CalendarDay"))]
#[serde(rename_all = "camelCase")]
pub struct Day {
    /// `YYYY-MM-DD`.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub date: Date,
    pub entries: Vec<Entry>,
}

/// The first and last day (both included) a calendar view covers.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "DateRange"))]
#[serde(rename_all = "camelCase")]
pub struct Range {
    /// `YYYY-MM-DD`.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub from: Date,
    /// `YYYY-MM-DD`.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub to: Date,
}

/// Most days `days` and `counts` cover (a little over a year, so a year view always fits).
pub const MAX_DAYS: i64 = 400;

fn check(from: Date, to: Date) -> Result<usize, DomainError> {
    let length = epoch_days(to) - epoch_days(from) + 1;
    if length < 1 {
        return Err(DomainError::invalid("to", "must not be before from"));
    }
    if length > MAX_DAYS {
        return Err(DomainError::invalid(
            "to",
            format!("a calendar range covers at most {MAX_DAYS} days"),
        ));
    }
    // At most MAX_DAYS, so the cast cannot truncate.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(length as usize)
}

/// Calls `visit` with every task the options keep and each date from `from` through `to` it
/// shows on, and whether that date is projected. Projected dates before `today` are skipped:
/// an overdue recurring task shows once, on its due date, not on every day it missed.
fn walk<'a>(
    tasks: &'a [Task],
    from: Date,
    to: Date,
    today: Date,
    options: &Options,
    mut visit: impl FnMut(&'a Task, Date, bool),
) {
    let projects: HashSet<&str> = options.projects.iter().map(String::as_str).collect();
    let labels: HashSet<&str> = options.labels.iter().map(String::as_str).collect();
    for task in tasks {
        let Some(due) = task.due else {
            continue;
        };
        if !options.keeps(task, &projects, &labels) {
            continue;
        }
        if !task.is_recurring() || task.is_completed() {
            if from <= due.date && due.date <= to {
                visit(task, due.date, false);
            }
            continue;
        }
        for date in occurrences(task, from, to) {
            let projected = date != due.date;
            if !projected || date >= today {
                visit(task, date, projected);
            }
        }
    }
}

/// Every day from `from` through `to` (at most `MAX_DAYS`), with the tasks it shows. `today`
/// is the user's local date, for the overdue flag.
pub fn days(
    tasks: &[Task],
    from: Date,
    to: Date,
    today: Date,
    options: &Options,
) -> Result<Vec<Day>, DomainError> {
    let length = check(from, to)?;
    let start = epoch_days(from);
    let mut found: Vec<Vec<(&Task, Entry)>> = vec![Vec::new(); length];
    walk(tasks, from, to, today, options, |task, date, projected| {
        let due = task.due.unwrap_or(Due::day(date));
        let completed = task.is_completed();
        let entry = Entry {
            id: task.id.clone(),
            date,
            time: due.time,
            projected,
            overdue: !projected && !completed && due.date < today,
            completed,
        };
        // `walk` only visits dates in the range.
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let index = (epoch_days(date) - start) as usize;
        if let Some(list) = found.get_mut(index) {
            list.push((task, entry));
        }
    });
    let mut list = Vec::with_capacity(length);
    let mut date = from;
    for mut entries in found {
        entries.sort_by(|(a, x), (b, y)| {
            x.time
                .cmp(&y.time)
                .then(a.priority.cmp(&b.priority))
                .then(a.order.total_cmp(&b.order))
                .then_with(|| a.id.cmp(&b.id))
        });
        list.push(Day {
            date,
            entries: entries.into_iter().map(|(_, entry)| entry).collect(),
        });
        date = date.tomorrow().unwrap_or(date);
    }
    Ok(list)
}

/// How many tasks each day from `from` through `to` shows (at most `MAX_DAYS`), for the year
/// view's heat map: one number per day, in order.
pub fn counts(
    tasks: &[Task],
    from: Date,
    to: Date,
    today: Date,
    options: &Options,
) -> Result<Vec<u32>, DomainError> {
    let length = check(from, to)?;
    let start = epoch_days(from);
    let mut counts = vec![0_u32; length];
    walk(tasks, from, to, today, options, |_, date, _| {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let index = (epoch_days(date) - start) as usize;
        if let Some(count) = counts.get_mut(index) {
            *count += 1;
        }
    });
    Ok(counts)
}

/// The week around `date`, starting on `start` (Monday unless the user picks another day).
pub fn week(date: Date, start: Weekday) -> Range {
    let back = i64::from(date.weekday().since(start));
    let from = date.saturating_sub(back.days());
    Range {
        from,
        to: from.saturating_add(6.days()),
    }
}

/// The 6 by 7 grid of a month view: the weeks from the one holding the first of `date`'s month,
/// with the days of the months around it that fill the first and last rows.
pub fn month(date: Date, start: Weekday) -> Range {
    let from = week(date.first_of_month(), start).from;
    Range {
        from,
        to: from.saturating_add(41.days()),
    }
}

/// The calendar year of `date`.
pub fn year(date: Date) -> Range {
    Range {
        from: date.first_of_year(),
        to: date.last_of_year(),
    }
}

/// Moves a task dropped on `date`: its due date moves there, keeping its time, and its start
/// date moves by the same number of days (Tasks.org moves the start with the due date). A task
/// without a due date becomes due that day, all day. Applied as a `TaskPatch`, so the usual
/// checks hold and the change is one undoable edit.
pub fn reschedule(task: &mut Task, date: Date, now: Timestamp) -> Result<(), DomainError> {
    let due = match task.due {
        Some(due) => Due {
            date,
            time: due.time,
        },
        None => Due::day(date),
    };
    let start = match (task.start, task.due) {
        (Some(start), Some(old)) => Some(Some(crate::recurrence::shift(start, old, due, false))),
        _ => None,
    };
    task.apply(
        TaskPatch {
            due: Some(Some(due)),
            start,
            ..TaskPatch::default()
        },
        now,
    )
}
