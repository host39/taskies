//! The next date of a recurring task, following Tasks.org's `RepeatTaskHelper`.

use jiff::Span;
use jiff::civil::{Date, DateTime, Time, Weekday};

use crate::error::DomainError;
use crate::model::{Due, Recurrence};
use crate::recurrence::rule::{Frequency, Rule, Until};

/// Months or weeks a search may look ahead before it gives up (a `5FR` rule skips months without
/// a fifth Friday; nothing valid skips this many).
const MAX_STEPS: i64 = 2_000;

fn add_days(date: Date, days: i64) -> Option<Date> {
    date.checked_add(Span::new().try_days(days).ok()?).ok()
}

/// The first day of the month `months` after `date`'s month.
fn month_start(date: Date, months: i64) -> Option<Date> {
    let index = i64::from(date.year()) * 12 + i64::from(date.month()) - 1 + months;
    let year = i16::try_from(index.div_euclid(12)).ok()?;
    let month = i8::try_from(index.rem_euclid(12) + 1).ok()?;
    Date::new(year, month, 1).ok()
}

/// `day` in the month that starts at `start`, or the month's last day when the month is shorter
/// (31 January monthly gives 28 or 29 February, as in Tasks.org).
fn clamp(start: Date, day: i8) -> Option<Date> {
    Date::new(start.year(), start.month(), day.min(start.days_in_month())).ok()
}

/// A `BYMONTHDAY` value in the month that starts at `start`, or `None` when the month has no
/// such day (RFC 5545 skips it).
fn month_day(start: Date, day: i8) -> Option<Date> {
    let last = start.days_in_month();
    let value = if day < 0 { last + 1 + day } else { day };
    if value < 1 || value > last {
        return None;
    }
    Date::new(start.year(), start.month(), value).ok()
}

/// The days a monthly rule picks in the month that starts at `start`, ascending. `anchor` is the
/// day of the start date, used when the rule has no `BYMONTHDAY` and no `BYDAY`.
fn month_dates(rule: &Rule, start: Date, anchor: i8) -> Vec<Date> {
    let mut dates: Vec<Date> = if rule.by_day.is_empty() {
        match rule.anchor() {
            Some(day) => clamp(start, day.unwrap_or(anchor)).into_iter().collect(),
            None => rule
                .by_month_day
                .iter()
                .filter_map(|day| month_day(start, *day))
                .collect(),
        }
    } else {
        let mut found = Vec::new();
        for by_day in &rule.by_day {
            if by_day.nth == 0 {
                let mut day = start;
                while day.month() == start.month() {
                    if day.weekday() == by_day.weekday {
                        found.push(day);
                    }
                    match add_days(day, 1) {
                        Some(next) => day = next,
                        None => break,
                    }
                }
            } else if let Ok(day) = start.nth_weekday_of_month(by_day.nth, by_day.weekday) {
                found.push(day);
            }
        }
        if !rule.by_month_day.is_empty() {
            found.retain(|date| {
                rule.by_month_day
                    .iter()
                    .any(|day| month_day(start, *day) == Some(*date))
            });
        }
        found
    };
    dates.sort_unstable();
    dates.dedup();
    dates
}

fn monthly(rule: &Rule, seed: Date) -> Option<Date> {
    let interval = i64::from(rule.interval);
    (0..MAX_STEPS).find_map(|step| {
        let start = month_start(seed, step * interval)?;
        month_dates(rule, start, seed.day())
            .into_iter()
            .find(|date| *date > seed)
    })
}

fn week_start(date: Date, start: Weekday) -> Option<Date> {
    let back =
        (date.weekday().to_monday_zero_offset() - start.to_monday_zero_offset()).rem_euclid(7);
    add_days(date, -i64::from(back))
}

/// RFC 5545 weekly expansion: the chosen weekdays in the seed's week, then every `interval`
/// weeks after it.
fn weekly(rule: &Rule, seed: Date) -> Option<Date> {
    let first = week_start(seed, rule.week_start.unwrap_or(Weekday::Monday))?;
    let interval = i64::from(rule.interval);
    (0..MAX_STEPS).find_map(|step| {
        let week = add_days(first, step * interval * 7)?;
        let mut dates: Vec<Date> = (0..7)
            .filter_map(|offset| add_days(week, offset))
            .filter(|date| rule.by_day.iter().any(|day| day.weekday == date.weekday()))
            .collect();
        dates.sort_unstable();
        dates.into_iter().find(|date| *date > seed)
    })
}

/// Tasks.org's weekly repeat after completion: skip `interval - 1` weeks, then take the first
/// chosen weekday after that day.
fn weekly_after(rule: &Rule, seed: Date) -> Option<Date> {
    let base = add_days(seed, (i64::from(rule.interval) - 1) * 7)?;
    (1..=7)
        .filter_map(|offset| add_days(base, offset))
        .find(|date| rule.by_day.iter().any(|day| day.weekday == date.weekday()))
}

fn yearly(rule: &Rule, seed: Date) -> Option<Date> {
    let year = i16::try_from(i64::from(seed.year()) + i64::from(rule.interval)).ok()?;
    let start = Date::new(year, seed.month(), 1).ok()?;
    clamp(start, seed.day())
}

/// True when `due` is on or before the end of the series.
pub(crate) fn within(until: Option<Until>, due: Due) -> bool {
    match (until, due.time) {
        (None, _) => true,
        (Some(Until::DateTime { at, .. }), Some(time)) => due.date.to_datetime(time) <= at,
        (Some(until), _) => due.date <= until.date(),
    }
}

fn timed_step(rule: &Rule) -> Span {
    let interval = i64::from(rule.interval);
    match rule.frequency {
        Frequency::Hourly => Span::new().hours(interval),
        _ => Span::new().minutes(interval),
    }
}

fn need_time() -> DomainError {
    DomainError::invalid(
        "recurrence",
        "a task that repeats every few minutes or hours needs a due time",
    )
}

/// The first occurrence strictly after `seed`, ignoring `COUNT` but not `UNTIL`.
/// `after_completion` selects Tasks.org's weekday rule for weekly repeats after completion.
pub(crate) fn after(
    rule: &Rule,
    seed: Due,
    after_completion: bool,
) -> Result<Option<Due>, DomainError> {
    let next = if rule.frequency.is_timed() {
        let time = seed.time.ok_or_else(need_time)?;
        seed.date
            .to_datetime(time)
            .checked_add(timed_step(rule))
            .ok()
            .map(|at| Due::at(at.date(), at.time()))
    } else {
        let date = match rule.frequency {
            Frequency::Daily => add_days(seed.date, i64::from(rule.interval)),
            Frequency::Weekly if rule.by_day.is_empty() => {
                add_days(seed.date, i64::from(rule.interval) * 7)
            }
            Frequency::Weekly if after_completion => weekly_after(rule, seed.date),
            Frequency::Weekly => weekly(rule, seed.date),
            Frequency::Monthly => monthly(rule, seed.date),
            _ => yearly(rule, seed.date),
        };
        date.map(|date| Due {
            date,
            time: seed.time,
        })
    };
    Ok(next.filter(|due| within(rule.until, *due)))
}

/// Where the next date is counted from: the due date, or the completion (at the due time of day
/// for daily and longer repeats, as Tasks.org does).
fn seed(rule: &Rule, due: Due, from_completion: bool, completed: DateTime) -> Due {
    if !from_completion {
        return due;
    }
    if rule.frequency.is_timed() {
        let minute = Time::new(completed.hour(), completed.minute(), 0, 0).unwrap_or_default();
        return Due::at(completed.date(), minute);
    }
    Due {
        date: completed.date(),
        time: due.time,
    }
}

/// The task's next due date after it is completed at the local time `completed`, or `None` when
/// the series has ended (this was the last of `COUNT`, or the next date is past `UNTIL`).
///
/// Missed occurrences are not skipped: a daily task 3 days overdue moves to the day after its
/// due date, as in Tasks.org. Dates and times are floating, so daylight saving time never moves
/// a due time.
pub fn next(
    due: Due,
    recurrence: &Recurrence,
    completed: DateTime,
) -> Result<Option<Due>, DomainError> {
    let rule = Rule::parse(&recurrence.rule)?;
    step(&rule, due, recurrence.from_completion, completed)
}

pub(crate) fn step(
    rule: &Rule,
    due: Due,
    from_completion: bool,
    completed: DateTime,
) -> Result<Option<Due>, DomainError> {
    if rule.frequency.is_timed() && due.time.is_none() {
        return Err(need_time());
    }
    if rule.count == Some(1) {
        return Ok(None);
    }
    let seed = seed(rule, due, from_completion, completed);
    after(rule, seed, from_completion)
}

/// Moves a start date along with its due date (Tasks.org's `setDueDateAdjustingHideUntil`): a
/// start equal to the due date stays equal; otherwise it moves by the same number of days, or by
/// the same time span for minute and hour repeats.
pub(crate) fn shift(start: Due, old: Due, new: Due, timed: bool) -> Due {
    if start == old {
        return new;
    }
    let moved = if timed {
        let at = |due: Due| due.date.to_datetime(due.time.unwrap_or_default());
        at(old)
            .until(at(new))
            .ok()
            .and_then(|span| at(start).checked_add(span).ok())
            .map(|at| Due {
                date: at.date(),
                time: start.time.map(|_| at.time()),
            })
    } else {
        old.date
            .until(new.date)
            .ok()
            .and_then(|span| start.date.checked_add(span).ok())
            .map(|date| Due {
                date,
                time: start.time,
            })
    };
    let moved = moved.unwrap_or(start);
    // A start before the due date never ends up after it.
    if start.date <= old.date && moved.date > new.date {
        return Due {
            date: new.date,
            time: start.time.and(new.time),
        };
    }
    moved
}
