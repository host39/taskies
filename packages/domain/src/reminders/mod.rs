//! Reminders (issue #7): when each open task rings, worked out from its reminder list.
//!
//! The apps call `due` on a timer with the window since their last check: every alarm in
//! `(after, until]` rings, and a task whose alarms piled up while the app was closed rings once,
//! for the latest. Times are floating wall-clock times like due dates (`crate::model::Due`); the
//! caller converts them to and from its clock.
//!
//! The rules are decided here:
//!
//! - **At start** and **at due** ring at the date's time, or at `Options::time` for an all-day
//!   date. **Before due** rings `minutes` before that.
//! - **Interval** repeats from its own local date and time until completion.
//! - **When overdue** rings at `Options::time` on each day after the task fell due, until the
//!   task is completed or moved.
//! - A **snooze** rings once at its time, and while it is ahead, the task's other alarms are
//!   quiet. Snoozes stay on the device that set them, so the caller keeps them.
//! - Completed tasks never ring. A recurring task rings for its current occurrence; completing
//!   it moves the dates, and the reminders with them.

mod interval;
mod quiet;
mod snooze;
mod summary;
pub use interval::{IntervalTicks, interval_ticks};
pub use quiet::{QuietHours, QuietWindow};
pub use snooze::{SnoozeChoice, SnoozeTarget, snooze_target};
pub use summary::{DailySummary, SummarySchedule};

#[cfg(test)]
mod tests;

use std::cmp::Reverse;
use std::collections::BinaryHeap;

use jiff::ToSpan;
use jiff::civil::{DateTime, Time};
use serde::{Deserialize, Serialize};

use crate::model::{Due, Reminder, ReminderMode, Task};

/// The default reminder time for all-day tasks.
pub const DEFAULT_TIME: Time = Time::constant(9, 0, 0, 0);

/// Settings that shape when reminders ring.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(export, rename = "ReminderOptions")
)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    /// When all-day dates ring, and when "when overdue" rings each day (`HH:MM:SS`).
    #[cfg_attr(feature = "ts", ts(type = "string", optional))]
    #[serde(default = "default_time")]
    pub time: Time,
    #[serde(
        default,
        deserialize_with = "quiet::deserialize",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub quiet_hours: Option<QuietHours>,
}

fn default_time() -> Time {
    DEFAULT_TIME
}

impl Default for Options {
    fn default() -> Self {
        Self {
            time: DEFAULT_TIME,
            quiet_hours: None,
        }
    }
}

/// A snoozed task: it rings again at `until`, and not before.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Snooze {
    pub task_id: String,
    /// `YYYY-MM-DDTHH:MM:SS`, floating.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub until: DateTime,
}

/// Why an alarm rings, for its notification text.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "AlarmReason"))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Reason {
    DateTime,
    Interval {
        #[cfg_attr(feature = "ts", ts(type = "string"))]
        at: DateTime,
        minutes: u32,
    },
    Start,
    Due,
    BeforeDue {
        minutes: u32,
    },
    Overdue,
    Snooze,
}

/// One task ringing.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Alarm {
    pub task_id: String,
    /// `YYYY-MM-DDTHH:MM:SS`, floating.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub at: DateTime,
    pub reason: Reason,
    /// How the app rings it: once, five times, or until handled.
    pub mode: ReminderMode,
}

/// When a date rings: its time, or the reminder time for an all-day date.
fn ring(due: &Due, options: &Options) -> DateTime {
    due.date.to_datetime(due.time.unwrap_or(options.time))
}

/// When `reminder` first rings on a task with these dates, for the editor to show; `None` while
/// the date it needs is missing. "When overdue" first rings on the day after the due date.
pub fn first(
    reminder: &Reminder,
    start: Option<&Due>,
    due: Option<&Due>,
    options: &Options,
) -> Option<DateTime> {
    scheduled(reminder, start, due, options).map(|at| options.delivery(at))
}

fn scheduled(
    reminder: &Reminder,
    start: Option<&Due>,
    due: Option<&Due>,
    options: &Options,
) -> Option<DateTime> {
    match (reminder, start, due) {
        (Reminder::AtDateTime { at }, _, _) => Some(*at),
        (Reminder::Interval { at, minutes }, _, _) if *minutes > 0 => Some(*at),
        (Reminder::AtStart, Some(start), _) => Some(ring(start, options)),
        (Reminder::AtDue, _, Some(due)) => Some(ring(due, options)),
        (Reminder::BeforeDue { minutes }, _, Some(due)) => ring(due, options)
            .checked_sub(i64::from(*minutes).minutes())
            .ok(),
        (Reminder::Overdue, _, Some(due)) => due
            .date
            .checked_add(1.day())
            .ok()
            .map(|day| day.to_datetime(options.time)),
        _ => None,
    }
}

/// The nearest times around a cursor for each rule. Overdue is a daily local interval.
fn candidates<'a>(
    task: &'a Task,
    cursor: DateTime,
    options: &'a Options,
) -> impl Iterator<Item = (IntervalTicks, Reason)> + 'a {
    task.reminders.iter().filter_map(move |reminder| {
        let at = scheduled(reminder, task.start.as_ref(), task.due.as_ref(), options)?;
        let reason = match *reminder {
            Reminder::AtDateTime { .. } => Reason::DateTime,
            Reminder::Interval { at, minutes } => Reason::Interval { at, minutes },
            Reminder::AtStart => Reason::Start,
            Reminder::AtDue => Reason::Due,
            Reminder::BeforeDue { minutes } => Reason::BeforeDue { minutes },
            Reminder::Overdue => Reason::Overdue,
        };
        let ticks = match *reminder {
            Reminder::Interval { minutes, .. } => interval_ticks(at, minutes, cursor)?,
            Reminder::Overdue => interval_ticks(at, 24 * 60, cursor)?,
            _ => IntervalTicks {
                latest: (at <= cursor).then_some(at),
                next: (at > cursor).then_some(at),
            },
        };
        Some((ticks, reason))
    })
}

/// A fixed time still wins a tie. Use the same winner for timers and catch-up.
fn latest(task: &Task, until: DateTime, options: &Options) -> Option<(DateTime, Reason)> {
    candidates(task, until, options)
        .filter_map(|(ticks, reason)| Some((ticks.latest?, reason)))
        .max_by_key(|(at, reason)| (*at, *reason == Reason::DateTime))
}

fn next_delivery(task: &Task, after: DateTime, options: &Options) -> Option<DateTime> {
    candidates(task, after, options)
        .filter_map(|(ticks, _)| ticks.next)
        .min()
        .map(|at| options.delivery(at))
}

fn pending<'a>(task: &Task, snoozes: &'a [Snooze], after: DateTime) -> Option<&'a Snooze> {
    snoozes
        .iter()
        .find(|snooze| snooze.task_id == task.id && snooze.until > after)
}

/// The alarms that ring in `(after, until]`: at most one per task (its latest), in time order.
pub fn due(
    tasks: &[Task],
    snoozes: &[Snooze],
    after: DateTime,
    until: DateTime,
    options: &Options,
) -> Vec<Alarm> {
    // The caller holds its last check while quiet. Rewinding it would replay alarms
    // already delivered before quiet hours were enabled.
    if options.quiet_until(until).is_some() {
        return Vec::new();
    }
    let mut alarms: Vec<Alarm> = tasks
        .iter()
        .filter(|task| !task.is_completed())
        .filter_map(|task| {
            let (at, reason) = match pending(task, snoozes, after) {
                Some(snooze) => (snooze.until, Reason::Snooze),
                None => latest(task, until, options)?,
            };
            (at > after && at <= until).then(|| Alarm {
                task_id: task.id.clone(),
                at: options.delivery(at),
                reason,
                mode: task.reminder_mode,
            })
        })
        .collect();
    alarms.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.task_id.cmp(&b.task_id)));
    alarms
}

/// The next time any task rings after `after`, within `horizon` days, for scheduling a timer.
pub fn next(
    tasks: &[Task],
    snoozes: &[Snooze],
    after: DateTime,
    horizon: i64,
    options: &Options,
) -> Option<DateTime> {
    let until = after.checked_add(horizon.days()).ok()?;
    upcoming(tasks, snoozes, after, until, options, 1)
        .first()
        .map(|alarm| alarm.at)
}

/// Deliveries in (after, until], ordered by time and task ID. Keep just the next
/// delivery per task, so even a one-minute interval costs one slot in the heap.
pub fn upcoming(
    tasks: &[Task],
    snoozes: &[Snooze],
    after: DateTime,
    until: DateTime,
    options: &Options,
    limit: usize,
) -> Vec<Alarm> {
    if limit == 0 || until <= after {
        return Vec::new();
    }
    let after = options.cursor(after);
    let mut queue: BinaryHeap<_> = tasks
        .iter()
        .enumerate()
        .filter(|(_, task)| !task.is_completed())
        .filter_map(|(index, task)| {
            let snooze = pending(task, snoozes, after);
            let at = match snooze {
                Some(snooze) => options.delivery(snooze.until),
                None => next_delivery(task, after, options)?,
            };
            (at <= until).then_some(Reverse((at, task.id.as_str(), index, snooze.is_some())))
        })
        .collect();
    let mut alarms = Vec::new();
    while let Some(Reverse((at, id, index, snoozed))) = queue.pop() {
        let task = &tasks[index];
        // Resolve at the end of Quiet Hours to coalesce every deferred tick.
        let reason = if snoozed {
            Reason::Snooze
        } else if let Some((_, reason)) = latest(task, at, options) {
            reason
        } else {
            continue;
        };
        alarms.push(Alarm {
            task_id: id.to_owned(),
            at,
            reason,
            mode: task.reminder_mode,
        });
        if alarms.len() == limit {
            break;
        }
        if let Some(next) = next_delivery(task, at, options).filter(|next| *next <= until) {
            queue.push(Reverse((next, id, index, false)));
        }
    }
    alarms
}

/// Where a snooze of `minutes` from `now` rings.
pub fn snooze(task_id: &str, now: DateTime, minutes: u32) -> Option<Snooze> {
    now.checked_add(i64::from(minutes).minutes())
        .ok()
        .map(|until| Snooze {
            task_id: task_id.to_owned(),
            until,
        })
}
