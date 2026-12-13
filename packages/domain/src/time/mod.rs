//! Time tracking (issue #17): timers and manual time entries, totals, reports and CSV export.
//!
//! A timer is a stored `TimeEntry` without an end, so it keeps running while the app is closed:
//! its elapsed time is always worked out from the stored start and the clock the caller
//! passes in. `start` stops any other running timer unless parallel timers are allowed, and
//! returns every entry it changed; `pause`, `resume` and `stop` follow. `NewEntry` and
//! `EntryPatch` add and edit entries by hand, with the checks in `check_span`. `totals` rolls
//! subtasks into their parents, `summary` reports a range by task, project or label, and `csv`
//! exports entries (RFC 4180).
//!
//! Local dates use a fixed offset from UTC (`offset_minutes`, as in `crate::filter::Clock`):
//! a report across a daylight saving change may put up to an hour near midnight on the
//! neighbouring day.

mod duration;
mod report;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

use crate::error::DomainError;
use crate::model::{TimeEntry, Timestamp};

pub use crate::time::duration::{MAX_MINUTES, parse_duration};
pub use crate::time::report::{
    By, Period, Row, Summary, Total, csv, local, period, summary, totals,
};

const MINUTE: i64 = 60_000;

/// The longest entry added or edited by hand: a day. Timers have no limit.
pub const MAX_SPAN: i64 = 24 * 60 * MINUTE;

/// Longest note, in characters.
pub const MAX_NOTE: usize = 1_000;

/// How far ahead of the clock a manual entry may end, for clocks a little out of step.
const SLACK: i64 = MINUTE;

fn clean_note(note: &str) -> Result<String, DomainError> {
    let note = note.trim();
    if note.chars().count() > MAX_NOTE {
        return Err(DomainError::invalid(
            "note",
            format!("must be at most {MAX_NOTE} characters"),
        ));
    }
    Ok(note.to_owned())
}

/// Checks a finished span entered by hand: it ends after it starts, lasts at most a day, and
/// is not in the future.
pub fn check_span(start: Timestamp, end: Timestamp, now: Timestamp) -> Result<(), DomainError> {
    if end <= start {
        return Err(DomainError::invalid("endedAt", "must be after the start"));
    }
    if end - start > MAX_SPAN {
        return Err(DomainError::invalid(
            "endedAt",
            "an entry can last at most 24 hours",
        ));
    }
    if end > now + SLACK {
        return Err(DomainError::invalid("endedAt", "must not be in the future"));
    }
    Ok(())
}

/// Where a manual entry ends: `ended_at`, or `minutes` after the start. Exactly one is given.
fn end(
    start: Timestamp,
    ended_at: Option<Timestamp>,
    minutes: Option<u32>,
) -> Result<Timestamp, DomainError> {
    match (ended_at, minutes) {
        (Some(end), None) => Ok(end),
        (None, Some(0)) => Err(DomainError::invalid("minutes", "must be at least 1")),
        (None, Some(minutes)) => Ok(start + i64::from(minutes) * MINUTE),
        (Some(_), Some(_)) => Err(DomainError::invalid(
            "minutes",
            "give an end time or a duration, not both",
        )),
        (None, None) => Err(DomainError::invalid(
            "endedAt",
            "give an end time or a duration",
        )),
    }
}

/// A time entry added by hand: a start, and an end or a duration in minutes.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct NewEntry {
    pub task_id: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub started_at: Timestamp,
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    #[serde(default)]
    pub ended_at: Option<Timestamp>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default)]
    pub minutes: Option<u32>,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<String>"))]
    #[serde(default)]
    pub note: String,
}

impl NewEntry {
    pub fn create(self, id: String, now: Timestamp) -> Result<TimeEntry, DomainError> {
        if self.task_id.trim().is_empty() {
            return Err(DomainError::invalid("taskId", "must not be empty"));
        }
        let ended_at = end(self.started_at, self.ended_at, self.minutes)?;
        check_span(self.started_at, ended_at, now)?;
        Ok(TimeEntry {
            id,
            task_id: self.task_id,
            started_at: self.started_at,
            ended_at: Some(ended_at),
            paused_at: None,
            paused_ms: 0,
            note: clean_note(&self.note)?,
            created_at: now,
            updated_at: now,
        })
    }
}

/// A change to an entry. Absent fields stay as they are. Giving a running entry an end (or a
/// duration) stops it there.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct EntryPatch {
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<Timestamp>,
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<Timestamp>,
    /// A duration instead of an end: the entry then ends this many minutes after its start.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minutes: Option<u32>,
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl TimeEntry {
    /// Checks a whole entry, as it arrives in a sync push: a task, a note, an end and a pause
    /// no earlier than the start, a pause only while the timer runs, and no negative paused
    /// time. Entries made by timers have no length limit, so `check_span` does not apply.
    pub fn check(&self) -> Result<(), DomainError> {
        if self.task_id.trim().is_empty() {
            return Err(DomainError::invalid("taskId", "must not be empty"));
        }
        clean_note(&self.note)?;
        if self.ended_at.is_some_and(|end| end < self.started_at) {
            return Err(DomainError::invalid(
                "endedAt",
                "must not be before the start",
            ));
        }
        match self.paused_at {
            Some(_) if self.ended_at.is_some() => {
                return Err(DomainError::invalid(
                    "pausedAt",
                    "a stopped timer cannot be paused",
                ));
            }
            Some(paused) if paused < self.started_at => {
                return Err(DomainError::invalid(
                    "pausedAt",
                    "must not be before the start",
                ));
            }
            _ => {}
        }
        if self.paused_ms < 0 {
            return Err(DomainError::invalid("pausedMs", "must not be negative"));
        }
        Ok(())
    }

    /// Applies a patch, all or nothing. Editing the start or end of an entry clears its paused
    /// time: the edited span is the time worked. A running entry keeps running unless the patch
    /// gives it an end; its start must not be after now (or after the moment it was paused).
    pub fn apply(&mut self, patch: EntryPatch, now: Timestamp) -> Result<(), DomainError> {
        let mut next = self.clone();
        if let Some(note) = &patch.note {
            next.note = clean_note(note)?;
        }
        let timed =
            patch.started_at.is_some() || patch.ended_at.is_some() || patch.minutes.is_some();
        if timed {
            let start = patch.started_at.unwrap_or(self.started_at);
            let stops = patch.ended_at.is_some() || patch.minutes.is_some();
            if self.is_running() && !stops {
                let limit = self.paused_at.unwrap_or(now);
                if start > limit {
                    return Err(DomainError::invalid("startedAt", "must not be after now"));
                }
                next.started_at = start;
            } else {
                let ended_at = match (patch.ended_at, patch.minutes) {
                    (None, None) => self.ended_at.unwrap_or(now),
                    (ended_at, minutes) => end(start, ended_at, minutes)?,
                };
                check_span(start, ended_at, now)?;
                next.started_at = start;
                next.ended_at = Some(ended_at);
                next.paused_at = None;
                next.paused_ms = 0;
            }
        }
        if next != *self {
            next.updated_at = now;
            *self = next;
        }
        Ok(())
    }
}

/// Stops every running entry except `keep`; returns the stopped ones.
fn stop_others(entries: &[TimeEntry], keep: &str, now: Timestamp) -> Vec<TimeEntry> {
    entries
        .iter()
        .filter(|entry| entry.is_running() && entry.id != keep)
        .filter_map(|entry| stop(entry, now).ok())
        .collect()
}

/// Starts a timer on a task. A paused timer on the task resumes; a running one carries on and
/// nothing changes. Unless `parallel`, every other running timer stops first. Returns every
/// entry it changed or created (the new one last).
pub fn start(
    entries: &[TimeEntry],
    task_id: &str,
    id: String,
    now: Timestamp,
    parallel: bool,
) -> Result<Vec<TimeEntry>, DomainError> {
    if task_id.trim().is_empty() {
        return Err(DomainError::invalid("taskId", "must not be empty"));
    }
    if let Some(current) = entries
        .iter()
        .find(|entry| entry.task_id == task_id && entry.is_running())
    {
        if current.is_paused() {
            return resume(entries, &current.id, now, parallel);
        }
        return Ok(Vec::new());
    }
    let mut changed = if parallel {
        Vec::new()
    } else {
        stop_others(entries, "", now)
    };
    changed.push(TimeEntry {
        id,
        task_id: task_id.to_owned(),
        started_at: now,
        ended_at: None,
        paused_at: None,
        paused_ms: 0,
        note: String::new(),
        created_at: now,
        updated_at: now,
    });
    Ok(changed)
}

/// Pauses a running timer.
pub fn pause(entry: &TimeEntry, now: Timestamp) -> Result<TimeEntry, DomainError> {
    if !entry.is_running() {
        return Err(DomainError::invalid("id", "this timer has already stopped"));
    }
    if entry.is_paused() {
        return Err(DomainError::invalid("id", "this timer is already paused"));
    }
    let mut paused = entry.clone();
    paused.paused_at = Some(now.max(entry.started_at));
    paused.updated_at = now;
    Ok(paused)
}

/// Resumes a paused timer: the pause is added to its paused time. Unless `parallel`, every
/// other running timer stops. Returns every entry it changed (the resumed one last).
pub fn resume(
    entries: &[TimeEntry],
    id: &str,
    now: Timestamp,
    parallel: bool,
) -> Result<Vec<TimeEntry>, DomainError> {
    let entry = entries
        .iter()
        .find(|entry| entry.id == id)
        .ok_or_else(|| DomainError::invalid("id", "this timer no longer exists"))?;
    let Some(paused_at) = entry.paused_at.filter(|_| entry.is_running()) else {
        return Err(DomainError::invalid("id", "this timer is not paused"));
    };
    let mut changed = if parallel {
        Vec::new()
    } else {
        stop_others(entries, id, now)
    };
    let mut resumed = entry.clone();
    resumed.paused_ms += (now - paused_at).max(0);
    resumed.paused_at = None;
    resumed.updated_at = now;
    changed.push(resumed);
    Ok(changed)
}

/// Stops a running timer at `now`. A paused one stops too, and its pause counts as paused time.
pub fn stop(entry: &TimeEntry, now: Timestamp) -> Result<TimeEntry, DomainError> {
    if !entry.is_running() {
        return Err(DomainError::invalid("id", "this timer has already stopped"));
    }
    let end = now.max(entry.started_at);
    let mut stopped = entry.clone();
    if let Some(paused_at) = stopped.paused_at.take() {
        stopped.paused_ms += (end - paused_at).max(0);
    }
    stopped.ended_at = Some(end);
    stopped.updated_at = now;
    Ok(stopped)
}
