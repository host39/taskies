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
//! - **When overdue** rings at `Options::time` on each day after the task fell due, until the
//!   task is completed or moved.
//! - A **snooze** rings once at its time, and while it is ahead, the task's other alarms are
//!   quiet. Snoozes stay on the device that set them, so the caller keeps them.
//! - Completed tasks never ring. A recurring task rings for its current occurrence; completing
//!   it moves the dates, and the reminders with them.

mod quiet;
mod summary;
pub use quiet::{QuietHours, QuietWindow};
pub use summary::{DailySummary, SummarySchedule};

#[cfg(test)]
mod tests;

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
    Start,
    Due,
    BeforeDue { minutes: u32 },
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

/// The latest "when overdue" alarm at or before `until`: the reminder time on a day after the
/// due date.
fn overdue(due: &Due, until: DateTime, options: &Options) -> Option<DateTime> {
    let day = if until.time() >= options.time {
        until.date()
    } else {
        until.date().checked_sub(1.day()).ok()?
    };
    let at = day.to_datetime(options.time);
    (day > due.date).then_some(at)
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

/// Every alarm of one task, latest last, ignoring snoozes.
fn candidates(task: &Task, until: DateTime, options: &Options) -> Vec<(DateTime, Reason)> {
    let mut found = Vec::new();
    for reminder in &task.reminders {
        let reason = match reminder {
            Reminder::AtDateTime { .. } => Reason::DateTime,
            Reminder::AtStart => Reason::Start,
            Reminder::AtDue => Reason::Due,
            Reminder::BeforeDue { minutes } => Reason::BeforeDue { minutes: *minutes },
            Reminder::Overdue => Reason::Overdue,
        };
        let at = match (reminder, &task.due) {
            (Reminder::Overdue, Some(due)) => overdue(due, until, options),
            _ => scheduled(reminder, task.start.as_ref(), task.due.as_ref(), options),
        };
        found.extend(at.map(|at| (at, reason)));
    }
    found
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
            let snooze = snoozes.iter().find(|snooze| snooze.task_id == task.id);
            let found = match snooze {
                // Snoozed past the window: quiet until then.
                Some(snooze) if snooze.until > until => return None,
                Some(snooze) if snooze.until > after => vec![(snooze.until, Reason::Snooze)],
                _ => candidates(task, until, options),
            };
            found
                .into_iter()
                .filter(|(at, _)| *at > after && *at <= until)
                .max_by_key(|(at, reason)| (*at, *reason == Reason::DateTime))
                .map(|(at, reason)| Alarm {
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
    let until = options.cursor(after.checked_add(horizon.days()).ok()?);
    let after = options.cursor(after);
    let mut earliest: Option<DateTime> = None;
    for task in tasks.iter().filter(|task| !task.is_completed()) {
        let snooze = snoozes.iter().find(|snooze| snooze.task_id == task.id);
        let times: Vec<DateTime> = match snooze {
            Some(snooze) if snooze.until > after => vec![snooze.until],
            _ => ahead(task, after, options),
        };
        for at in times.into_iter().filter(|at| *at > after && *at <= until) {
            earliest = Some(earliest.map_or(at, |current| current.min(at)));
        }
    }
    earliest.map(|at| options.delivery(at))
}

/// A task's alarm times after `after`: fixed ones, and the next "when overdue" ring.
fn ahead(task: &Task, after: DateTime, options: &Options) -> Vec<DateTime> {
    let mut times: Vec<DateTime> = candidates(task, after, options)
        .into_iter()
        .filter(|(_, reason)| *reason != Reason::Overdue)
        .map(|(at, _)| at)
        .collect();
    if let (true, Some(due)) = (task.reminders.contains(&Reminder::Overdue), &task.due) {
        // The reminder time on the first day after the due date that is still ahead.
        let first = due.date.checked_add(1.day()).ok();
        let mut day = first.map_or(after.date(), |first| first.max(after.date()));
        if day.to_datetime(options.time) <= after {
            day = day.checked_add(1.day()).unwrap_or(day);
        }
        times.push(day.to_datetime(options.time));
    }
    times
}

/// Every alarm in `(after, until]`, in time order, at most `limit`: what a phone schedules ahead
/// with the system, since the app does not run in the background there. "When overdue" rings on
/// each day of the window; a snooze replaces the task's other alarms until it rings.
pub fn upcoming(
    tasks: &[Task],
    snoozes: &[Snooze],
    after: DateTime,
    until: DateTime,
    options: &Options,
    limit: usize,
) -> Vec<Alarm> {
    let after = options.cursor(after);
    let until = options.cursor(until);
    let mut alarms = Vec::new();
    for task in tasks.iter().filter(|task| !task.is_completed()) {
        let alarm = |at: DateTime, reason: Reason| Alarm {
            task_id: task.id.clone(),
            at,
            reason,
            mode: task.reminder_mode,
        };
        let snooze = snoozes.iter().find(|snooze| snooze.task_id == task.id);
        let quiet = match snooze {
            Some(snooze) if snooze.until > after => {
                if snooze.until <= until {
                    alarms.push(alarm(snooze.until, Reason::Snooze));
                }
                options.delivery(snooze.until)
            }
            _ => after,
        };
        for (at, reason) in candidates(task, until, options) {
            if reason != Reason::Overdue && at > quiet && at <= until {
                alarms.push(alarm(at, reason));
            }
        }
        if let (true, Some(due)) = (task.reminders.contains(&Reminder::Overdue), &task.due) {
            let mut day = due.date.checked_add(1.day()).ok();
            while let Some(current) = day {
                let at = current.to_datetime(options.time);
                if at > until {
                    break;
                }
                if at > quiet {
                    alarms.push(alarm(at, Reason::Overdue));
                }
                day = current.checked_add(1.day()).ok();
                // Skip straight to the window: a task overdue for years still costs one step.
                if let Some(next) = day
                    && next < quiet.date()
                {
                    day = Some(quiet.date());
                }
            }
        }
    }
    alarms.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.task_id.cmp(&b.task_id)));
    // As in due(), a fixed time wins ties. Coalesce before applying the device limit.
    alarms.dedup_by(|later, first| {
        if later.at != first.at || later.task_id != first.task_id {
            return false;
        }
        if later.reason == Reason::DateTime {
            first.reason = later.reason;
        }
        true
    });
    if options.quiet_hours.is_some() {
        // Preserve the latest reason when several alarms move to the same delivery time.
        for alarm in &mut alarms {
            alarm.at = options.delivery(alarm.at);
        }
        alarms.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.task_id.cmp(&b.task_id)));
        alarms.dedup_by(|later, first| {
            if later.task_id != first.task_id || later.at != first.at {
                return false;
            }
            first.reason = later.reason;
            true
        });
    }
    alarms.truncate(limit);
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
