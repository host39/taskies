use jiff::ToSpan;
use jiff::civil::{Date, DateTime, Time};
use serde::{Deserialize, Deserializer, Serialize};

use crate::reminders::Options;

/// Daily local times. A window that crosses midnight ends the next morning.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct QuietHours {
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub start: Time,
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub end: Time,
}

/// One full local interval, including its start and excluding its end.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct QuietWindow {
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub start: DateTime,
    #[cfg_attr(feature = "ts", ts(type = "string"))]
    pub end: DateTime,
}

// An invalid optional setting from another device must not disable every alarm.
pub(super) fn deserialize<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<QuietHours>, D::Error> {
    let value = serde_json::Value::deserialize(input)?;
    Ok(serde_json::from_value(value).ok())
}

impl QuietHours {
    fn on(self, day: Date) -> Option<QuietWindow> {
        let last = if self.end < self.start {
            day.tomorrow().ok()?
        } else {
            day
        };
        Some(QuietWindow {
            start: day.to_datetime(self.start),
            end: last.to_datetime(self.end),
        })
    }
}

impl Options {
    fn hours(&self) -> Option<QuietHours> {
        self.quiet_hours.filter(|hours| hours.start != hours.end)
    }

    fn current(&self, local: DateTime) -> Option<QuietWindow> {
        let hours = self.hours()?;
        let day = if local.time() < hours.start {
            local.date().yesterday().ok()?
        } else {
            local.date()
        };
        hours.on(day).filter(|window| local < window.end)
    }

    /// The local end of quiet hours if delivery must wait.
    pub fn quiet_until(&self, local: DateTime) -> Option<DateTime> {
        self.current(local).map(|window| window.end)
    }

    /// Full windows intersecting [after, until]. Device clocks resolve DST at both endpoints.
    pub fn quiet_windows(&self, after: DateTime, until: DateTime) -> Vec<QuietWindow> {
        let Some(hours) = self.hours() else {
            return Vec::new();
        };
        if after > until {
            return Vec::new();
        }
        let mut day = self
            .current(after)
            .map_or(after.date(), |window| window.start.date());
        let mut windows = Vec::new();
        while let Some(window) = hours.on(day) {
            if window.start > until {
                break;
            }
            if window.end > after {
                windows.push(window);
            }
            let Ok(next) = day.tomorrow() else { break };
            day = next;
        }
        windows
    }

    pub(super) fn delivery(&self, at: DateTime) -> DateTime {
        self.quiet_until(at).unwrap_or(at)
    }

    // A check inside quiet hours still needs the alarms at and after the window's start.
    pub(super) fn cursor(&self, local: DateTime) -> DateTime {
        self.current(local).map_or(local, |window| {
            window
                .start
                .checked_sub(1.nanosecond())
                .unwrap_or(DateTime::MIN)
        })
    }
}
