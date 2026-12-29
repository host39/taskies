use jiff::SignedDuration;
use jiff::civil::DateTime;
use serde::Serialize;

/// Scheduled local times before Quiet Hours or snoozes are applied.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct IntervalTicks {
    /// The latest tick at or before the cursor, absent before the first tick.
    pub latest: Option<DateTime>,
    /// The first tick strictly after the cursor, absent past the calendar limit.
    pub next: Option<DateTime>,
}

/// Find the two adjacent ticks in constant time. A device can keep one timer
/// and recompute after a late wake without expanding the intervening minutes.
pub fn interval_ticks(at: DateTime, minutes: u32, cursor: DateTime) -> Option<IntervalTicks> {
    if minutes == 0 {
        return None;
    }
    if cursor < at {
        return Some(IntervalTicks {
            latest: None,
            next: Some(at),
        });
    }
    let step = i64::from(minutes) * 60;
    let elapsed = at.duration_until(cursor).as_secs();
    let offset = elapsed - elapsed % step;
    let latest = at.checked_add(SignedDuration::from_secs(offset)).ok()?;
    Some(IntervalTicks {
        latest: Some(latest),
        next: latest.checked_add(SignedDuration::from_secs(step)).ok(),
    })
}
