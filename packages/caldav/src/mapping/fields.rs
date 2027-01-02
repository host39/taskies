//! How each Taskies field reads from a `VTODO` property. `read` uses these to build a task;
//! `write` uses them to tell whether a property already holds a task's value.

use jiff::tz::TimeZone;
use taskies_domain::recurrence::parse_rrule;
use taskies_domain::{Due, Recurrence, Timestamp};

use crate::ical::{Component, Property, When, millis, split_list};
use crate::mapping::label_key;

pub(crate) fn due(property: &Property, zone: Option<&TimeZone>) -> Option<Due> {
    let (date, time) = When::read(property)?.local(zone);
    Some(Due { date, time })
}

/// `1` to `4` are p1, `5` is p2, `6` to `9` are p3, `0` and anything else p4.
pub fn decode_priority(value: i64) -> u8 {
    match value {
        1..=4 => 1,
        5 => 2,
        6..=9 => 3,
        _ => 4,
    }
}

/// The `PRIORITY` value for a Taskies priority; none for p4.
pub fn encode_priority(priority: u8) -> Option<u8> {
    match priority {
        1 => Some(1),
        2 => Some(5),
        3 => Some(9),
        _ => None,
    }
}

pub(crate) fn priority(property: Option<&Property>) -> u8 {
    decode_priority(
        property
            .and_then(|property| property.value.trim().parse::<i64>().ok())
            .unwrap_or_default(),
    )
}

/// The supported recurrence of an `RRULE`, or the error when Taskies cannot follow it.
pub(crate) fn recurrence(property: &Property) -> Option<Recurrence> {
    parse_rrule(&property.value).ok()
}

/// Category keys of every `CATEGORIES` property, in order, without duplicates.
pub(crate) fn categories(todo: &Component) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for property in todo
        .properties
        .iter()
        .filter(|property| property.is("CATEGORIES"))
    {
        for name in split_list(&property.value) {
            if !names
                .iter()
                .any(|known| label_key(known) == label_key(&name))
            {
                names.push(name);
            }
        }
    }
    names
}

/// A `RELATED-TO` that names the parent: `RELTYPE=PARENT` or no `RELTYPE` (RFC 5545).
pub(crate) fn is_parent(property: &Property) -> bool {
    property.is("RELATED-TO")
        && property
            .get("RELTYPE")
            .is_none_or(|kind| kind.eq_ignore_ascii_case("PARENT"))
}

/// When the task was completed, or none while it is open. `STATUS:COMPLETED` without a
/// `COMPLETED` time counts from `LAST-MODIFIED`, then `fallback`.
pub(crate) fn completed(todo: &Component, fallback: Timestamp) -> Option<Timestamp> {
    let at = todo.property("COMPLETED").and_then(millis);
    let done = todo
        .property("STATUS")
        .is_some_and(|status| status.value.trim().eq_ignore_ascii_case("COMPLETED"));
    match (at, done) {
        (Some(at), _) => Some(at),
        (None, true) => Some(
            todo.property("LAST-MODIFIED")
                .and_then(millis)
                .unwrap_or(fallback),
        ),
        (None, false) => None,
    }
}

/// Two timestamps name the same second (iCalendar has no milliseconds).
pub(crate) fn same_second(left: Timestamp, right: Timestamp) -> bool {
    left.div_euclid(1000) == right.div_euclid(1000)
}
