//! Project a Habits schedule onto one open task. The caller merges pending events
//! with accepted history by ID and excludes archived habits before planning.

#[cfg(test)]
mod tests;

use jiff::ToSpan;
use jiff::civil::{Date, Weekday};
use serde::{Deserialize, Serialize};

use crate::DomainError;
use crate::calendar::week;
use crate::filter::context::epoch_days;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "lowercase")]
pub enum HabitCadence {
    Daily,
    Alternate,
    Days,
    Weekly,
    Custom,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HabitSchedule {
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    #[serde(with = "date_only")]
    pub starts: Date,
    pub cadence: HabitCadence,
    // Sunday is zero. The rule lists weekdays Monday first.
    pub days: Vec<u8>,
    pub target: u8,
    pub per_day: u8,
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<u16>"))]
    #[serde(default, with = "interval", skip_serializing_if = "Option::is_none")]
    pub interval: Option<u16>,
    pub rule: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct HabitPlan {
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub date: Date,
    pub rule: String,
    pub remaining: u8,
}

// Jiff also accepts timestamps. Habits only accepts YYYY-MM-DD.
mod date_only {
    use jiff::civil::Date;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub(super) fn serialize<S: Serializer>(value: &Date, serializer: S) -> Result<S::Ok, S::Error> {
        value.serialize(serializer)
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<Date, D::Error> {
        let value = String::deserialize(input)?;
        value
            .parse::<Date>()
            .ok()
            .filter(|date| date.to_string() == value)
            .ok_or_else(|| serde::de::Error::custom("Expected a date in YYYY-MM-DD format"))
    }
}

// The interval may be absent but cannot be null.
mod interval {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    #[expect(
        clippy::ref_option,
        reason = "Serde passes a reference to the complete field"
    )]
    pub(super) fn serialize<S: Serializer>(
        value: &Option<u16>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        value.serialize(serializer)
    }
    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        input: D,
    ) -> Result<Option<u16>, D::Error> {
        u16::deserialize(input).map(Some)
    }
}

fn valid_date(date: Date) -> bool {
    (1900..=2100).contains(&date.year())
}

impl HabitSchedule {
    fn valid(&self) -> bool {
        if !valid_date(self.starts)
            || !(1..=7).contains(&self.target)
            || !(1..=20).contains(&self.per_day)
            || self.interval.is_some_and(|days| !(1..=365).contains(&days))
            || self.days.len() > 7
            || self
                .days
                .iter()
                .enumerate()
                .any(|(index, day)| *day > 6 || self.days[..index].contains(day))
        {
            return false;
        }
        match self.cadence {
            HabitCadence::Daily => self.rule == "FREQ=DAILY",
            HabitCadence::Weekly => self.rule == "FREQ=WEEKLY",
            HabitCadence::Alternate => self.rule == "FREQ=DAILY;INTERVAL=2",
            HabitCadence::Custom => match self.interval {
                None => false,
                Some(1) => self.rule == "FREQ=DAILY",
                Some(days) => self.rule == format!("FREQ=DAILY;INTERVAL={days}"),
            },
            HabitCadence::Days => {
                let names = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
                let days = [1, 2, 3, 4, 5, 6, 0]
                    .into_iter()
                    .filter(|day| self.days.contains(day))
                    .map(|day| names[usize::from(day)])
                    .collect::<Vec<_>>()
                    .join(",");
                !days.is_empty() && self.rule == format!("FREQ=WEEKLY;BYDAY={days}")
            }
        }
    }

    fn due(&self, date: Date, credits: u8) -> bool {
        match self.cadence {
            HabitCadence::Daily => true,
            HabitCadence::Weekly => credits < self.target,
            HabitCadence::Days => self
                .days
                .contains(&(date.weekday().to_sunday_zero_offset() as u8)),
            HabitCadence::Alternate | HabitCadence::Custom => {
                let interval = if self.cadence == HabitCadence::Alternate {
                    2
                } else {
                    self.interval.expect("validated custom schedule")
                };
                (epoch_days(date) - epoch_days(self.starts)) % i64::from(interval) == 0
            }
        }
    }
}

/// Find the next unfinished date within the longest supported interval.
/// Each event contributes one date, including multiple events on the same day.
pub fn plan(
    schedules: &[HabitSchedule],
    completed: &[Date],
    today: Date,
) -> Result<Option<HabitPlan>, DomainError> {
    const HORIZON: usize = 365;

    if !(1..=3660).contains(&schedules.len())
        || !schedules
            .windows(2)
            .all(|pair| pair[0].starts < pair[1].starts)
        || !schedules.iter().all(HabitSchedule::valid)
    {
        return Err(DomainError::invalid("schedules", "Invalid habit schedule"));
    }
    if !valid_date(today) {
        return Err(DomainError::invalid(
            "today",
            "Expected a year between 1900 and 2100",
        ));
    }

    // Replay the current week to credit days under their own targets, without
    // carrying unfinished work forward. At most six days precede the search.
    let start = today.max(schedules[0].starts);
    let first = week(start, Weekday::Monday).from.max(schedules[0].starts);
    let offset = |date| (epoch_days(date) - epoch_days(first)) as usize;
    let mut counts = [0u8; 6 + HORIZON + 1];
    for &date in completed {
        if !valid_date(date) {
            return Err(DomainError::invalid(
                "completed",
                "Expected a year between 1900 and 2100",
            ));
        }
        if date >= first
            && let Some(count) = counts.get_mut(offset(date))
        {
            *count = count.saturating_add(1);
        }
    }

    let mut credits = 0;
    for (date, count) in first
        .series(1.day())
        .zip(counts)
        .take(offset(start) + HORIZON + 1)
    {
        if !valid_date(date) {
            break;
        }
        let index = schedules.partition_point(|entry| entry.starts <= date);
        let schedule = &schedules[index - 1];
        if date.weekday() == Weekday::Monday || schedule.cadence != HabitCadence::Weekly {
            credits = 0;
        }
        if !schedule.due(date, credits) {
            continue;
        }
        if count >= schedule.per_day {
            if schedule.cadence == HabitCadence::Weekly {
                credits += 1;
            }
        } else if date >= start {
            return Ok(Some(HabitPlan {
                date,
                rule: schedule.rule.clone(),
                remaining: schedule.per_day - count,
            }));
        }
    }
    Ok(None)
}
