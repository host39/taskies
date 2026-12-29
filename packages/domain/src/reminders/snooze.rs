use jiff::civil::{DateTime, Time};
use serde::{Deserialize, Serialize};

/// A choice made on the device that received the reminder.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "kind", deny_unknown_fields)]
pub enum SnoozeChoice {
    FifteenMinutes,
    OneHour,
    Tomorrow,
    #[serde(deserialize_with = "crate::model::fixed_time")]
    Custom {
        #[cfg_attr(feature = "ts", ts(type = "string"))]
        at: DateTime,
    },
}

/// The device adds elapsed minutes to the instant of the action or resolves a
/// local target once in its current zone. It stores the resulting deadline.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum SnoozeTarget {
    Elapsed {
        minutes: u32,
    },
    Local {
        #[cfg_attr(feature = "ts", ts(type = "string"))]
        at: DateTime,
    },
}

/// Compute the requested delay before Quiet Hours. The caller must check that
/// the local time exists and its resolved instant is still in the future.
pub fn snooze_target(
    choice: SnoozeChoice,
    now: DateTime,
    reminder_time: Time,
) -> Option<SnoozeTarget> {
    let at = match choice {
        SnoozeChoice::FifteenMinutes => return Some(SnoozeTarget::Elapsed { minutes: 15 }),
        SnoozeChoice::OneHour => return Some(SnoozeTarget::Elapsed { minutes: 60 }),
        SnoozeChoice::Tomorrow => now.date().tomorrow().ok()?.to_datetime(reminder_time),
        SnoozeChoice::Custom { at } => at,
    };
    (at > now && at.year() > 0 && at.subsec_nanosecond() == 0).then_some(SnoozeTarget::Local { at })
}
