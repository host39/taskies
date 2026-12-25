use jiff::civil::{Date, DateTime, Time};
use jiff::tz::{Offset, TimeZone};
use jiff::{SignedDuration, Timestamp, ToSpan};

use crate::ical::component::Component;
use crate::ical::line::Property;

/// A DATE or DATE-TIME value as iCalendar writes it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum When {
    /// `VALUE=DATE`: an all-day value.
    Date(Date),
    /// A local time without a zone ("floating").
    Floating(DateTime),
    /// A UTC time, written with `Z`.
    Utc(DateTime),
    /// A local time in the zone a `TZID` parameter names.
    Zoned(DateTime, String),
}

impl When {
    /// Reads the value of a DATE or DATE-TIME property such as `DUE` or `DTSTART`.
    pub fn read(property: &Property) -> Option<Self> {
        let value = property.value.trim();
        let is_date = property
            .get("VALUE")
            .is_some_and(|kind| kind.eq_ignore_ascii_case("DATE"));
        if is_date || value.len() == 8 {
            return parse_date(value).map(Self::Date);
        }
        if let Some(utc) = value.strip_suffix(['Z', 'z']) {
            return parse_datetime(utc).map(Self::Utc);
        }
        let local = parse_datetime(value)?;
        Some(match property.get("TZID") {
            Some(tzid) => Self::Zoned(local, tzid.to_owned()),
            None => Self::Floating(local),
        })
    }

    /// The property `name` holding this value.
    pub fn write(&self, name: &str) -> Property {
        match self {
            Self::Date(date) => Property::new(name, format_date(*date)).param("VALUE", "DATE"),
            Self::Floating(local) => Property::new(name, format_datetime(*local)),
            Self::Utc(utc) => Property::new(name, format!("{}Z", format_datetime(*utc))),
            Self::Zoned(local, tzid) => {
                Property::new(name, format_datetime(*local)).param("TZID", tzid)
            }
        }
    }

    /// The local wall time in `user`'s zone. Values in a zone this build does not know are
    /// read as floating times; with no `user` zone, UTC and zoned values keep their wall time.
    pub fn local(&self, user: Option<&TimeZone>) -> (Date, Option<Time>) {
        let shifted = |local: DateTime, source: &TimeZone| match user {
            Some(user) => local
                .to_zoned_datetime(source.clone())
                .map(|zoned| zoned.with_time_zone(user.clone()).datetime())
                .unwrap_or(local),
            None => local,
        };
        let local = match self {
            Self::Date(date) => return (*date, None),
            Self::Floating(local) => *local,
            Self::Utc(utc) => shifted(*utc, &TimeZone::UTC),
            Self::Zoned(local, tzid) => match zone(tzid) {
                Some(source) => shifted(*local, &source),
                None => *local,
            },
        };
        (local.date(), Some(local.time()))
    }

    /// The instant this value names, in milliseconds; floating and unknown zones count as UTC.
    pub fn millis(&self) -> Option<i64> {
        let (local, source) = match self {
            Self::Date(date) => (date.to_datetime(Time::midnight()), TimeZone::UTC),
            Self::Floating(local) | Self::Utc(local) => (*local, TimeZone::UTC),
            Self::Zoned(local, tzid) => (*local, zone(tzid).unwrap_or(TimeZone::UTC)),
        };
        local
            .to_zoned_datetime(source)
            .ok()
            .map(|zoned| zoned.timestamp().as_millisecond())
    }
}

/// The milliseconds of a UTC or zoned DATE-TIME property (`CREATED`, `LAST-MODIFIED`).
pub fn millis(property: &Property) -> Option<i64> {
    When::read(property)?.millis()
}

/// `20261204T093000Z` for milliseconds since the epoch.
pub fn format_utc(millis: i64) -> String {
    let utc = Timestamp::from_millisecond(millis)
        .unwrap_or(Timestamp::UNIX_EPOCH)
        .to_zoned_datetime(TimeZone::UTC)
        .datetime();
    format!("{}Z", format_datetime(utc))
}

/// Looks up a `TZID`: an IANA name, or one with a prefix such as Mozilla's
/// `/mozilla.org/20050126_1/Europe/Berlin`.
pub fn zone(tzid: &str) -> Option<TimeZone> {
    let tzid = tzid.trim();
    if tzid.is_empty() {
        return None;
    }
    if let Ok(found) = TimeZone::get(tzid) {
        return Some(found);
    }
    let mut rest = tzid.trim_start_matches('/');
    while let Some((_, tail)) = rest.split_once('/') {
        if let Ok(found) = TimeZone::get(tail) {
            return Some(found);
        }
        rest = tail;
    }
    None
}

/// A `VTIMEZONE` for `tzid`, listing each offset change from a year before `around` to five
/// years after it, or one fixed observance for a zone without changes in that span.
pub fn vtimezone(tzid: &str, source: &TimeZone, around: DateTime) -> Component {
    let mut component = Component::new("VTIMEZONE").push(Property::new("TZID", tzid));
    let anchor = around
        .to_zoned_datetime(source.clone())
        .map(|zoned| zoned.timestamp())
        .unwrap_or(Timestamp::UNIX_EPOCH);
    let start = anchor
        .checked_sub(SignedDuration::from_hours(366 * 24))
        .unwrap_or(anchor);
    let end = anchor
        .to_zoned_datetime(TimeZone::UTC)
        .checked_add(5.years())
        .map(|zoned| zoned.timestamp())
        .unwrap_or(anchor);
    for transition in source.following(start) {
        let at = transition.timestamp();
        if at > end {
            break;
        }
        let before = source.to_offset(at.checked_sub(SignedDuration::from_secs(1)).unwrap_or(at));
        let kind = if transition.dst().is_dst() {
            "DAYLIGHT"
        } else {
            "STANDARD"
        };
        component.components.push(observance(
            kind,
            before.to_datetime(at),
            before,
            transition.offset(),
            transition.abbreviation(),
        ));
    }
    if component.components.is_empty() {
        let offset = source.to_offset(anchor);
        let epoch = Date::constant(1970, 1, 1).to_datetime(Time::midnight());
        let name = source.to_offset_info(anchor).abbreviation().to_owned();
        component
            .components
            .push(observance("STANDARD", epoch, offset, offset, &name));
    }
    component
}

fn observance(kind: &str, start: DateTime, from: Offset, to: Offset, name: &str) -> Component {
    let mut component = Component::new(kind)
        .push(Property::new("DTSTART", format_datetime(start)))
        .push(Property::new("TZOFFSETFROM", format_offset(from)))
        .push(Property::new("TZOFFSETTO", format_offset(to)));
    if !name.is_empty() {
        component = component.push(Property::new("TZNAME", crate::ical::escape(name)));
    }
    component
}

fn format_offset(offset: Offset) -> String {
    let seconds = offset.seconds();
    let sign = if seconds < 0 { '-' } else { '+' };
    let seconds = seconds.unsigned_abs();
    let (hours, minutes, rest) = (seconds / 3600, seconds % 3600 / 60, seconds % 60);
    if rest == 0 {
        format!("{sign}{hours:02}{minutes:02}")
    } else {
        format!("{sign}{hours:02}{minutes:02}{rest:02}")
    }
}

fn format_date(date: Date) -> String {
    format!("{:04}{:02}{:02}", date.year(), date.month(), date.day())
}

fn format_datetime(local: DateTime) -> String {
    format!(
        "{}T{:02}{:02}{:02}",
        format_date(local.date()),
        local.hour(),
        local.minute(),
        local.second()
    )
}

fn number(text: &str) -> Option<i16> {
    if text.bytes().all(|byte| byte.is_ascii_digit()) {
        text.parse().ok()
    } else {
        None
    }
}

fn parse_date(text: &str) -> Option<Date> {
    if text.len() != 8 || !text.is_ascii() {
        return None;
    }
    let year = number(text.get(..4)?)?;
    let month = i8::try_from(number(text.get(4..6)?)?).ok()?;
    let day = i8::try_from(number(text.get(6..8)?)?).ok()?;
    Date::new(year, month, day).ok()
}

fn parse_datetime(text: &str) -> Option<DateTime> {
    if text.len() != 15 || !text.is_ascii() || !text.get(8..9)?.eq_ignore_ascii_case("T") {
        return None;
    }
    let date = parse_date(text.get(..8)?)?;
    let part = |range: std::ops::Range<usize>| -> Option<i8> {
        i8::try_from(number(text.get(range)?)?).ok()
    };
    // A leap second (60) becomes 59, which jiff and Taskies can hold.
    let second = part(13..15)?.min(59);
    let time = Time::new(part(9..11)?, part(11..13)?, second, 0).ok()?;
    Some(date.to_datetime(time))
}
