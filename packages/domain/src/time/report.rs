//! Totals, reports and CSV export over time entries.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write;

use jiff::civil::{Date, DateTime, Weekday};
use jiff::tz::Offset;
use serde::{Deserialize, Serialize};

use crate::calendar::{self, Range};
use crate::error::DomainError;
use crate::filter::context::epoch_days;
use crate::model::{Label, Project, Task, TimeEntry, Timestamp};

const DAY: i64 = 86_400_000;

/// Time on one task, in milliseconds.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "TimeTotal"))]
#[serde(rename_all = "camelCase")]
pub struct Total {
    /// Logged on the task itself.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub own: i64,
    /// Logged on the task and all its subtasks.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub total: i64,
}

/// Time per task, keyed by task id, with subtasks rolled into their parents. Only tasks with
/// an entry on themselves or a subtask are listed; entries of tasks that no longer exist are
/// left out. Running timers count up to `now`.
pub fn totals(tasks: &[Task], entries: &[TimeEntry], now: Timestamp) -> BTreeMap<String, Total> {
    let known: HashSet<&str> = tasks.iter().map(|task| task.id.as_str()).collect();
    let mut own: HashMap<&str, i64> = HashMap::new();
    for entry in entries {
        if known.contains(entry.task_id.as_str()) {
            *own.entry(entry.task_id.as_str()).or_default() += entry.duration(now);
        }
    }
    let parents: HashMap<&str, &str> = tasks
        .iter()
        .filter_map(|task| {
            task.parent_id
                .as_deref()
                .filter(|parent| known.contains(parent))
                .map(|parent| (task.id.as_str(), parent))
        })
        .collect();
    let mut result: BTreeMap<String, Total> = BTreeMap::new();
    for (&id, &time) in &own {
        result.entry(id.to_owned()).or_default().own += time;
        // Walk up the parents; a cycle (bad data) stops at the first repeat.
        let mut seen: HashSet<&str> = HashSet::new();
        let mut current = Some(id);
        while let Some(task) = current {
            if !seen.insert(task) {
                break;
            }
            result.entry(task.to_owned()).or_default().total += time;
            current = parents.get(task).copied();
        }
    }
    result
}

/// What a report covers.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "TimePeriod"))]
#[serde(rename_all = "camelCase")]
pub enum Period {
    Day,
    Week,
    Month,
}

/// The day, week (from `week_start`) or calendar month that holds `date`.
pub fn period(period: Period, date: Date, week_start: Weekday) -> Range {
    match period {
        Period::Day => Range {
            from: date,
            to: date,
        },
        Period::Week => calendar::week(date, week_start),
        Period::Month => Range {
            from: date.first_of_month(),
            to: date.last_of_month(),
        },
    }
}

/// What a report groups by.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "TimeGroup"))]
#[serde(rename_all = "camelCase")]
pub enum By {
    /// Each task's own time; subtasks are rows of their own, so rows add up to the total.
    Task,
    /// The task's project (not rolled into parent projects).
    Project,
    /// Each label of the task: a task with two labels counts in both rows, so label rows may
    /// add up to more than the total. Tasks without labels are the row with an empty key.
    Label,
}

/// One row of a report.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "TimeRow"))]
#[serde(rename_all = "camelCase")]
pub struct Row {
    /// Task, project or label id; empty for "no label".
    pub key: String,
    /// Milliseconds in the whole range.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub total: i64,
    /// Milliseconds on each day of the range, in order.
    #[cfg_attr(feature = "ts", ts(type = "Array<number>"))]
    pub days: Vec<i64>,
}

/// Time logged over a range of local dates.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, rename = "TimeSummary"))]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    /// `YYYY-MM-DD`.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub from: Date,
    /// `YYYY-MM-DD`.
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub to: Date,
    /// Milliseconds in the range, each entry counted once.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub total: i64,
    /// Milliseconds on each day of the range, in order.
    #[cfg_attr(feature = "ts", ts(type = "Array<number>"))]
    pub days: Vec<i64>,
    /// Most time first, then by key.
    pub rows: Vec<Row>,
}

/// Most days a report covers.
pub const MAX_DAYS: i64 = 400;

fn check(range: Range) -> Result<usize, DomainError> {
    let length = epoch_days(range.to) - epoch_days(range.from) + 1;
    if length < 1 {
        return Err(DomainError::invalid("to", "must not be before from"));
    }
    if length > MAX_DAYS {
        return Err(DomainError::invalid(
            "to",
            format!("a report covers at most {MAX_DAYS} days"),
        ));
    }
    // At most MAX_DAYS, so the cast cannot truncate.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(length as usize)
}

/// The UTC instant a local day (days since 1970-01-01) starts at.
fn midnight(day: i64, offset_minutes: i32) -> Timestamp {
    day * DAY - i64::from(offset_minutes) * 60_000
}

/// An entry's worked time spread over the days of the range, by how much of its span falls on
/// each. Pauses are not stored with their times, so they shrink every day alike.
fn spread(
    entry: &TimeEntry,
    first: i64,
    length: usize,
    offset_minutes: i32,
    now: Timestamp,
    days: &mut [i64],
) {
    let end = entry.ended_at.unwrap_or(now).max(entry.started_at);
    let span = end - entry.started_at;
    let worked = entry.duration(now);
    if span <= 0 || worked <= 0 {
        return;
    }
    for (index, slot) in days.iter_mut().enumerate().take(length) {
        // Index is below MAX_DAYS.
        #[allow(clippy::cast_possible_wrap)]
        let day = first + index as i64;
        let from = midnight(day, offset_minutes).max(entry.started_at);
        let to = midnight(day + 1, offset_minutes).min(end);
        if to <= from {
            continue;
        }
        // i128 keeps the product exact; the result is at most `worked`.
        let share = i128::from(to - from) * i128::from(worked) / i128::from(span);
        #[allow(clippy::cast_possible_truncation)]
        let share = share as i64;
        *slot += share;
    }
}

/// Time logged from `range.from` through `range.to` (local dates at `offset_minutes` from
/// UTC), grouped `by` task, project or label. An entry across midnight counts on both days;
/// running timers count up to `now`. Entries of tasks that no longer exist are left out.
pub fn summary(
    tasks: &[Task],
    entries: &[TimeEntry],
    range: Range,
    by: By,
    offset_minutes: i32,
    now: Timestamp,
) -> Result<Summary, DomainError> {
    let length = check(range)?;
    let first = epoch_days(range.from);
    let start = midnight(first, offset_minutes);
    // Length is at most MAX_DAYS.
    #[allow(clippy::cast_possible_wrap)]
    let stop = midnight(first + length as i64, offset_minutes);
    let by_id: HashMap<&str, &Task> = tasks.iter().map(|task| (task.id.as_str(), task)).collect();
    let mut days = vec![0_i64; length];
    let mut rows: HashMap<String, Vec<i64>> = HashMap::new();
    for entry in entries {
        let Some(task) = by_id.get(entry.task_id.as_str()) else {
            continue;
        };
        if entry.started_at >= stop || entry.ended_at.unwrap_or(now) <= start {
            continue;
        }
        let mut share = vec![0_i64; length];
        spread(entry, first, length, offset_minutes, now, &mut share);
        let keys: Vec<String> = match by {
            By::Task => vec![task.id.clone()],
            By::Project => vec![task.project_id.clone()],
            By::Label if task.labels.is_empty() => vec![String::new()],
            By::Label => task.labels.clone(),
        };
        for key in keys {
            let row = rows.entry(key).or_insert_with(|| vec![0; length]);
            for (slot, time) in row.iter_mut().zip(&share) {
                *slot += time;
            }
        }
        for (slot, time) in days.iter_mut().zip(&share) {
            *slot += time;
        }
    }
    let mut rows: Vec<Row> = rows
        .into_iter()
        .map(|(key, days)| Row {
            key,
            total: days.iter().sum(),
            days,
        })
        .filter(|row| row.total > 0)
        .collect();
    rows.sort_by(|a, b| b.total.cmp(&a.total).then_with(|| a.key.cmp(&b.key)));
    Ok(Summary {
        from: range.from,
        to: range.to,
        total: days.iter().sum(),
        days,
        rows,
    })
}

/// The local wall-clock time of a UTC timestamp at `offset_minutes` from UTC.
pub fn local(stamp: Timestamp, offset_minutes: i32) -> DateTime {
    let offset =
        Offset::from_seconds(offset_minutes.clamp(-1_500, 1_500) * 60).unwrap_or(Offset::UTC);
    let instant = jiff::Timestamp::from_millisecond(stamp).unwrap_or(jiff::Timestamp::UNIX_EPOCH);
    offset.to_datetime(instant)
}

/// `YYYY-MM-DD HH:MM`, as spreadsheets read it.
fn stamp_text(stamp: Timestamp, offset_minutes: i32) -> String {
    let time = local(stamp, offset_minutes);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        time.year(),
        time.month(),
        time.day(),
        time.hour(),
        time.minute()
    )
}

/// `H:MM:SS`.
fn clock_text(millis: i64) -> String {
    let seconds = millis.max(0) / 1_000;
    format!(
        "{}:{:02}:{:02}",
        seconds / 3_600,
        seconds / 60 % 60,
        seconds % 60
    )
}

/// One CSV field (RFC 4180): quoted when it holds a comma, quote or line break, with quotes
/// doubled. Text that a spreadsheet would run as a formula (`=`, `+`, `-`, `@`) gets a leading
/// `'` so opening the file never runs anything.
fn field(value: &str, text: bool) -> String {
    let guarded = if text && value.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{value}")
    } else {
        value.to_owned()
    };
    if guarded.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", guarded.replace('"', "\"\""))
    } else {
        guarded
    }
}

/// The entries that overlap `range` as CSV (RFC 4180: comma separated, CRLF line ends, a header
/// row), oldest first. Columns: Date, Start, End, Duration (H:MM:SS), Hours (decimal), Task,
/// Project, Labels (`; ` separated), Note. Times are local at `offset_minutes`; a running timer
/// has an empty End and its time so far.
pub fn csv(
    tasks: &[Task],
    projects: &[Project],
    labels: &[Label],
    entries: &[TimeEntry],
    range: Range,
    offset_minutes: i32,
    now: Timestamp,
) -> Result<String, DomainError> {
    let length = check(range)?;
    let first = epoch_days(range.from);
    let start = midnight(first, offset_minutes);
    #[allow(clippy::cast_possible_wrap)]
    let stop = midnight(first + length as i64, offset_minutes);
    let tasks: HashMap<&str, &Task> = tasks.iter().map(|task| (task.id.as_str(), task)).collect();
    let projects: HashMap<&str, &str> = projects
        .iter()
        .map(|project| (project.id.as_str(), project.name.as_str()))
        .collect();
    let labels: HashMap<&str, &str> = labels
        .iter()
        .map(|label| (label.id.as_str(), label.name.as_str()))
        .collect();
    let mut picked: Vec<&TimeEntry> = entries
        .iter()
        .filter(|entry| entry.started_at < stop && entry.ended_at.unwrap_or(now) > start)
        .collect();
    picked.sort_by(|a, b| {
        a.started_at
            .cmp(&b.started_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut out = String::from("Date,Start,End,Duration,Hours,Task,Project,Labels,Note\r\n");
    for entry in picked {
        let task = tasks.get(entry.task_id.as_str());
        let title = task.map_or("", |task| task.title.as_str());
        let project = task
            .and_then(|task| projects.get(task.project_id.as_str()))
            .copied()
            .unwrap_or_default();
        let names: Vec<&str> = task
            .map(|task| {
                task.labels
                    .iter()
                    .filter_map(|id| labels.get(id.as_str()).copied())
                    .collect()
            })
            .unwrap_or_default();
        let worked = entry.duration(now);
        let begin = stamp_text(entry.started_at, offset_minutes);
        let end = entry
            .ended_at
            .map(|end| stamp_text(end, offset_minutes))
            .unwrap_or_default();
        // Milliseconds to hours with two decimals, rounded half up.
        let hundredths = (worked + 18_000) / 36_000;
        let _ = write!(
            out,
            "{},{},{},{},{}.{:02},{},{},{},{}\r\n",
            &begin[..10],
            begin,
            end,
            clock_text(worked),
            hundredths / 100,
            hundredths % 100,
            field(title, true),
            field(project, true),
            field(&names.join("; "), true),
            field(&entry.note, true),
        );
    }
    Ok(out)
}
