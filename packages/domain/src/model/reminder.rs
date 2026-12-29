use jiff::civil::DateTime;
use serde::{Deserialize, Deserializer, Serialize, de};

/// When a task reminds the user.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Reminder {
    /// A floating local time independent of the task's dates.
    #[serde(deserialize_with = "fixed_time")]
    AtDateTime {
        #[cfg_attr(feature = "ts", ts(type = "string"))]
        at: DateTime,
    },
    /// Repeat at a fixed local cadence while this task is open.
    #[serde(deserialize_with = "interval")]
    Interval {
        #[cfg_attr(feature = "ts", ts(type = "string"))]
        at: DateTime,
        minutes: u32,
    },
    /// At the start date (and time).
    AtStart,
    /// At the due date and time (at the default reminder time for an all-day task).
    AtDue,
    /// `minutes` before the due date and time.
    BeforeDue { minutes: u32 },
    /// Repeatedly while the task is overdue.
    Overdue,
}

// Jiff also accepts offsets and normalizes leap seconds. Require the exact local
// representation so an incoming reminder never silently changes its meaning.
pub(crate) fn fixed_time<'de, D: Deserializer<'de>>(input: D) -> Result<DateTime, D::Error> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Fixed {
        at: String,
    }
    let Fixed { at } = Fixed::deserialize(input)?;
    parse_anchor(&at)
}

fn interval<'de, D: Deserializer<'de>>(input: D) -> Result<(DateTime, u32), D::Error> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Interval {
        at: String,
        minutes: std::num::NonZeroU32,
    }
    let Interval { at, minutes } = Interval::deserialize(input)?;
    Ok((parse_anchor(&at)?, minutes.get()))
}

fn parse_anchor<E: de::Error>(at: &str) -> Result<DateTime, E> {
    at.parse::<DateTime>()
        .ok()
        .filter(|value| at.len() == 19 && value.year() > 0 && value.to_string() == at)
        .ok_or_else(|| de::Error::custom("expected a local reminder time in YYYY-MM-DDTHH:MM:SS"))
}

/// How a reminder rings.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum ReminderMode {
    /// One notification.
    #[default]
    Once,
    /// Rings five times.
    FiveTimes,
    /// Rings until dismissed.
    Nonstop,
}

impl ReminderMode {
    pub fn is_once(&self) -> bool {
        *self == Self::Once
    }
}

/// Longest "before due" offset: 30 days, in minutes.
pub const MAX_BEFORE: u32 = 30 * 24 * 60;
