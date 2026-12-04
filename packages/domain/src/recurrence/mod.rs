//! Recurring tasks (issue #6), following Tasks.org: completing a recurring task moves the same
//! task to its next date and keeps it open. See `docs/recurrence.md`.
//!
//! The stored form is `Recurrence` (an RRULE value plus "repeat after completion"); `Rule` is
//! its parsed form. `next` computes the next due date, `crate::tree::complete` applies it, and
//! `describe`, `presets` and `occurrences` serve the UI.

mod describe;
mod first;
mod next;
mod rule;

#[cfg(test)]
mod tests;

pub use crate::recurrence::describe::{Preset, describe, presets};
pub use crate::recurrence::first::first;
pub use crate::recurrence::next::next;
pub(crate) use crate::recurrence::next::{shift, step};
pub use crate::recurrence::rule::{ByDay, Frequency, MAX_NUMBER, Rule, Until};

use jiff::Unit;
use jiff::civil::Date;

use crate::error::DomainError;
use crate::model::{Due, Recurrence, Task};
use crate::recurrence::next::{after, within};

/// Most dates `occurrences` returns.
pub const MAX_OCCURRENCES: usize = 1_000;

/// Most steps `occurrences` takes from the due date before it stops looking.
const MAX_WALK: usize = 20_000;

impl Recurrence {
    /// Checks `rule` and stores it in canonical form.
    pub fn new(rule: &str, from_completion: bool) -> Result<Self, DomainError> {
        Ok(Self {
            rule: Rule::parse(rule)?.to_string(),
            from_completion,
        })
    }

    pub fn parse(&self) -> Result<Rule, DomainError> {
        Rule::parse(&self.rule)
    }
}

/// Reads an RRULE as it arrives over CalDAV or from an old Astrid / Tasks.org export: with or
/// without the `RRULE:` prefix, and with the legacy `FROM=COMPLETION` part that older Tasks.org
/// versions kept inside the rule (current Tasks.org keeps "repeat after completion" outside it).
pub fn parse_rrule(text: &str) -> Result<Recurrence, DomainError> {
    let mut from_completion = false;
    let parts: Vec<&str> = text
        .split(';')
        .filter(|part| {
            let Some((name, value)) = part.split_once('=') else {
                return true;
            };
            if !name.trim().eq_ignore_ascii_case("FROM") {
                return true;
            }
            from_completion = value.trim().eq_ignore_ascii_case("COMPLETION");
            false
        })
        .collect();
    Recurrence::new(&parts.join(";"), from_completion)
}

/// The RRULE value to write to CalDAV (`RRULE:` is the property name, not part of it). Like
/// Tasks.org, this writes the standard rule only: "repeat after completion" has no RFC 5545
/// form, so it stays with the task.
pub fn to_rrule(recurrence: &Recurrence) -> Result<String, DomainError> {
    Ok(recurrence.parse()?.to_string())
}

/// Occurrences of a timed (minute or hour) rule fall on `day` if some step lands on it.
fn timed_on(rule: &Rule, due: Due, day: Date) -> bool {
    let Some(time) = due.time else {
        return false;
    };
    let start = due.date.to_datetime(time);
    let step = i64::from(rule.interval)
        * match rule.frequency {
            Frequency::Hourly => 60,
            _ => 1,
        };
    let Ok(gap) = start.until((Unit::Minute, day.to_datetime(jiff::civil::Time::midnight())))
    else {
        return false;
    };
    let gap = gap.get_minutes();
    let index = if gap <= 0 { 0 } else { (gap + step - 1) / step };
    if rule.count.is_some_and(|count| index >= i64::from(count)) {
        return false;
    }
    let Ok(span) = jiff::Span::new().try_minutes(index * step) else {
        return false;
    };
    start
        .checked_add(span)
        .is_ok_and(|at| at.date() == day && within(rule.until, Due::at(at.date(), at.time())))
}

/// The dates from `from` through `to` on which an open task falls due, for the calendar (#3):
/// its due date and, for a recurring task, the dates after it as if each were completed on time.
/// At most `MAX_OCCURRENCES` dates, ascending. A completed task only shows its due date.
pub fn occurrences(task: &Task, from: Date, to: Date) -> Vec<Date> {
    let Some(due) = task.due else {
        return Vec::new();
    };
    let single = || {
        if from <= due.date && due.date <= to {
            vec![due.date]
        } else {
            Vec::new()
        }
    };
    if task.is_completed() {
        return single();
    }
    let Some(Ok(rule)) = task.recurrence.as_ref().map(Recurrence::parse) else {
        return single();
    };
    if rule.frequency.is_timed() {
        let mut dates = Vec::new();
        let mut day = from.max(due.date);
        while day <= to && dates.len() < MAX_OCCURRENCES {
            if timed_on(&rule, due, day) {
                dates.push(day);
            }
            match day.tomorrow() {
                Ok(next) => day = next,
                Err(_) => break,
            }
        }
        return dates;
    }
    let mut dates = Vec::new();
    let mut current = due;
    let limit = rule.count.map_or(usize::MAX, |count| count as usize);
    for index in 0..MAX_WALK.min(limit) {
        if current.date > to || dates.len() >= MAX_OCCURRENCES {
            break;
        }
        if (index > 0 || within(rule.until, current)) && current.date >= from {
            dates.push(current.date);
        }
        match after(&rule, current, false) {
            Ok(Some(next)) => current = next,
            _ => break,
        }
    }
    dates
}
