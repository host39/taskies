//! The RRULE subset Tasks.org supports: parsing, validation and canonical text.

use std::fmt;

use jiff::civil::{Date, DateTime, Time, Weekday};

use crate::error::DomainError;

/// Most repeats a rule may count (`COUNT`) and the largest `INTERVAL`.
pub const MAX_NUMBER: u32 = 10_000;

/// How often a rule repeats (`FREQ`). `SECONDLY` is not supported, as in Tasks.org's editor.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Frequency {
    Minutely,
    Hourly,
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

impl Frequency {
    /// Minutes and hours repeat by the clock; they need a due time.
    pub fn is_timed(self) -> bool {
        matches!(self, Self::Minutely | Self::Hourly)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Minutely => "MINUTELY",
            Self::Hourly => "HOURLY",
            Self::Daily => "DAILY",
            Self::Weekly => "WEEKLY",
            Self::Monthly => "MONTHLY",
            Self::Yearly => "YEARLY",
        }
    }
}

/// One `BYDAY` entry: a weekday, with an ordinal in monthly rules (`2TU` is the second Tuesday,
/// `-1FR` the last Friday). `nth` 0 means every such weekday.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct ByDay {
    pub weekday: Weekday,
    pub nth: i8,
}

impl ByDay {
    pub fn every(weekday: Weekday) -> Self {
        Self { weekday, nth: 0 }
    }
}

/// When a series ends (`UNTIL`). Dates and times are floating local values; a trailing `Z` is
/// kept for the round trip but not converted (see `docs/recurrence.md`).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Until {
    Date(Date),
    DateTime { at: DateTime, utc: bool },
}

impl Until {
    /// The last day an occurrence may fall on.
    pub fn date(self) -> Date {
        match self {
            Self::Date(date) => date,
            Self::DateTime { at, .. } => at.date(),
        }
    }
}

/// A parsed recurrence rule. `Display` writes the canonical text in Tasks.org's part order.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rule {
    pub frequency: Frequency,
    /// 1 or more.
    pub interval: u32,
    /// Occurrences left, counting the current one. Tasks.org lowers it by one on every completion
    /// and ends the series when the task is completed at 1.
    pub count: Option<u32>,
    pub until: Option<Until>,
    /// Weekdays (weekly and monthly rules). Kept but ignored for other frequencies, as Tasks.org
    /// does.
    pub by_day: Vec<ByDay>,
    /// Days of the month, 1 to 31 or -31 to -1 from the end (monthly rules only).
    pub by_month_day: Vec<i8>,
    /// `WKST`; weeks start on Monday when absent.
    pub week_start: Option<Weekday>,
}

fn invalid(message: impl Into<String>) -> DomainError {
    DomainError::invalid("recurrence", message)
}

pub(crate) fn weekday_code(weekday: Weekday) -> &'static str {
    match weekday {
        Weekday::Monday => "MO",
        Weekday::Tuesday => "TU",
        Weekday::Wednesday => "WE",
        Weekday::Thursday => "TH",
        Weekday::Friday => "FR",
        Weekday::Saturday => "SA",
        Weekday::Sunday => "SU",
    }
}

fn parse_weekday(code: &str) -> Option<Weekday> {
    Some(match code {
        "MO" => Weekday::Monday,
        "TU" => Weekday::Tuesday,
        "WE" => Weekday::Wednesday,
        "TH" => Weekday::Thursday,
        "FR" => Weekday::Friday,
        "SA" => Weekday::Saturday,
        "SU" => Weekday::Sunday,
        _ => return None,
    })
}

fn parse_number(name: &str, value: &str) -> Result<u32, DomainError> {
    match value.parse::<u32>() {
        Ok(number) if (1..=MAX_NUMBER).contains(&number) => Ok(number),
        _ => Err(invalid(format!(
            "{name} must be a whole number from 1 to {MAX_NUMBER}"
        ))),
    }
}

fn parse_until(value: &str) -> Result<Until, DomainError> {
    let error = || invalid("UNTIL must be a date (YYYYMMDD) or date-time (YYYYMMDDTHHMMSS)");
    let digits = |text: &str| -> Result<i16, DomainError> {
        if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(error());
        }
        text.parse().map_err(|_| error())
    };
    let part = |text: &str, from: usize, to: usize| -> Result<i16, DomainError> {
        digits(text.get(from..to).ok_or_else(error)?)
    };
    let narrow = |value: i16| i8::try_from(value).map_err(|_| error());
    let (day, rest) = value.split_at(value.len().min(8));
    if day.len() != 8 {
        return Err(error());
    }
    let date = Date::new(
        part(day, 0, 4)?,
        narrow(part(day, 4, 6)?)?,
        narrow(part(day, 6, 8)?)?,
    )
    .map_err(|_| error())?;
    if rest.is_empty() {
        return Ok(Until::Date(date));
    }
    let (clock, utc) = match rest.strip_suffix('Z') {
        Some(clock) => (clock, true),
        None => (rest, false),
    };
    let clock = clock.strip_prefix('T').ok_or_else(error)?;
    if clock.len() != 6 {
        return Err(error());
    }
    let time = Time::new(
        narrow(part(clock, 0, 2)?)?,
        narrow(part(clock, 2, 4)?)?,
        narrow(part(clock, 4, 6)?)?,
        0,
    )
    .map_err(|_| error())?;
    Ok(Until::DateTime {
        at: date.to_datetime(time),
        utc,
    })
}

fn parse_by_day(value: &str) -> Result<Vec<ByDay>, DomainError> {
    let mut days = Vec::new();
    for item in value.split(',') {
        let item = item.trim();
        let split = item.len().saturating_sub(2);
        let (ordinal, code) = item.split_at(split);
        let weekday = parse_weekday(code)
            .ok_or_else(|| invalid(format!("BYDAY has an unknown weekday: {item}")))?;
        let nth = if ordinal.is_empty() {
            0
        } else {
            match ordinal.trim_start_matches('+').parse::<i8>() {
                Ok(nth) if nth != 0 && (-5..=5).contains(&nth) => nth,
                _ => {
                    return Err(invalid(format!(
                        "BYDAY ordinals run from 1 to 5 or -5 to -1: {item}"
                    )));
                }
            }
        };
        let day = ByDay { weekday, nth };
        if !days.contains(&day) {
            days.push(day);
        }
    }
    Ok(days)
}

fn parse_month_days(value: &str) -> Result<Vec<i8>, DomainError> {
    let mut days = Vec::new();
    for item in value.split(',') {
        match item.trim().trim_start_matches('+').parse::<i8>() {
            Ok(day) if day != 0 && (-31..=31).contains(&day) => {
                if !days.contains(&day) {
                    days.push(day);
                }
            }
            _ => {
                return Err(invalid(format!(
                    "BYMONTHDAY values run from 1 to 31 or -31 to -1: {item}"
                )));
            }
        }
    }
    days.sort_unstable_by_key(|day| (*day < 0, *day));
    Ok(days)
}

/// Parts of RFC 5545 that Tasks.org cannot edit and Taskies does not repeat by.
const UNSUPPORTED: [&str; 9] = [
    "BYSECOND",
    "BYMINUTE",
    "BYHOUR",
    "BYYEARDAY",
    "BYWEEKNO",
    "BYMONTH",
    "BYSETPOS",
    "RSCALE",
    "SKIP",
];

impl Rule {
    /// A rule with only a frequency and an interval (at least 1).
    pub fn every(frequency: Frequency, interval: u32) -> Self {
        Self {
            frequency,
            interval: interval.max(1),
            count: None,
            until: None,
            by_day: Vec::new(),
            by_month_day: Vec::new(),
            week_start: None,
        }
    }

    /// Parses an RRULE value, with or without the `RRULE:` prefix. Parts are case-insensitive;
    /// unsupported parts are rejected with a message that names them.
    pub fn parse(text: &str) -> Result<Self, DomainError> {
        let text = text.trim();
        let text = match text.get(..6) {
            Some(prefix) if prefix.eq_ignore_ascii_case("RRULE:") => &text[6..],
            _ => text,
        };
        let mut frequency = None;
        let mut rule = Self::every(Frequency::Daily, 1);
        let mut seen: Vec<String> = Vec::new();
        for part in text
            .split(';')
            .map(str::trim)
            .filter(|part| !part.is_empty())
        {
            let (name, value) = part
                .split_once('=')
                .ok_or_else(|| invalid(format!("{part} is not a NAME=VALUE part")))?;
            let name = name.trim().to_ascii_uppercase();
            let value = value.trim().to_ascii_uppercase();
            // ical4j writes COUNT=-1 next to UNTIL, and some clients write an empty BYDAY;
            // Tasks.org drops both.
            if (name == "COUNT" && value == "-1") || (name == "BYDAY" && value.is_empty()) {
                continue;
            }
            if seen.contains(&name) {
                return Err(invalid(format!("{name} appears more than once")));
            }
            seen.push(name.clone());
            match name.as_str() {
                "FREQ" => {
                    frequency = Some(match value.as_str() {
                        "MINUTELY" => Frequency::Minutely,
                        "HOURLY" => Frequency::Hourly,
                        "DAILY" => Frequency::Daily,
                        "WEEKLY" => Frequency::Weekly,
                        "MONTHLY" => Frequency::Monthly,
                        "YEARLY" => Frequency::Yearly,
                        "SECONDLY" => {
                            return Err(invalid("repeating every few seconds is not supported"));
                        }
                        _ => return Err(invalid(format!("FREQ={value} is not a frequency"))),
                    });
                }
                "INTERVAL" => rule.interval = parse_number("INTERVAL", &value)?,
                "COUNT" => rule.count = Some(parse_number("COUNT", &value)?),
                "UNTIL" => rule.until = Some(parse_until(&value)?),
                "BYDAY" => rule.by_day = parse_by_day(&value)?,
                "BYMONTHDAY" => rule.by_month_day = parse_month_days(&value)?,
                "WKST" => {
                    rule.week_start = Some(
                        parse_weekday(&value)
                            .ok_or_else(|| invalid(format!("WKST={value} is not a weekday")))?,
                    );
                }
                _ if UNSUPPORTED.contains(&name.as_str()) => {
                    return Err(invalid(format!("{name} is not supported")));
                }
                _ => return Err(invalid(format!("{name} is not a recurrence rule part"))),
            }
        }
        rule.frequency = frequency.ok_or_else(|| invalid("FREQ is missing"))?;
        rule.check()?;
        rule.by_day
            .sort_by_key(|day| (day.weekday.to_monday_zero_offset(), day.nth));
        Ok(rule)
    }

    fn check(&self) -> Result<(), DomainError> {
        if self.count.is_some() && self.until.is_some() {
            return Err(invalid(
                "a rule ends either after COUNT times or at UNTIL, not both",
            ));
        }
        if !self.by_month_day.is_empty() && self.frequency != Frequency::Monthly {
            return Err(invalid("BYMONTHDAY is only supported in monthly rules"));
        }
        if self.frequency != Frequency::Monthly && self.by_day.iter().any(|day| day.nth != 0) {
            return Err(invalid(
                "BYDAY ordinals such as 2TU are only supported in monthly rules",
            ));
        }
        Ok(())
    }

    /// The single day of the month a monthly rule anchors to, if it has one: `BYMONTHDAY=d` or
    /// no `BYMONTHDAY` at all (then the day of the start date).
    pub(crate) fn anchor(&self) -> Option<Option<i8>> {
        match self.by_month_day.as_slice() {
            [] => Some(None),
            [day] if *day > 0 => Some(Some(*day)),
            _ => None,
        }
    }

    /// True for `FREQ=MONTHLY;BYMONTHDAY=-1`.
    pub fn is_last_day(&self) -> bool {
        self.frequency == Frequency::Monthly
            && self.by_day.is_empty()
            && self.by_month_day.as_slice() == [-1]
    }
}

impl fmt::Display for Rule {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "FREQ={}", self.frequency.name())?;
        if let Some(start) = self.week_start {
            write!(f, ";WKST={}", weekday_code(start))?;
        }
        match self.until {
            Some(Until::Date(date)) => write!(f, ";UNTIL={}", date.strftime("%Y%m%d"))?,
            Some(Until::DateTime { at, utc }) => write!(
                f,
                ";UNTIL={}{}",
                at.strftime("%Y%m%dT%H%M%S"),
                if utc { "Z" } else { "" }
            )?,
            None => {}
        }
        if let Some(count) = self.count {
            write!(f, ";COUNT={count}")?;
        }
        if self.interval > 1 {
            write!(f, ";INTERVAL={}", self.interval)?;
        }
        if !self.by_month_day.is_empty() {
            let days: Vec<String> = self.by_month_day.iter().map(i8::to_string).collect();
            write!(f, ";BYMONTHDAY={}", days.join(","))?;
        }
        if !self.by_day.is_empty() {
            let days: Vec<String> = self
                .by_day
                .iter()
                .map(|day| match day.nth {
                    0 => weekday_code(day.weekday).to_owned(),
                    nth => format!("{nth}{}", weekday_code(day.weekday)),
                })
                .collect();
            write!(f, ";BYDAY={}", days.join(","))?;
        }
        Ok(())
    }
}
