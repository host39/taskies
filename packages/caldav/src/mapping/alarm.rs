//! The subset of RFC 5545 display alarms that has an exact Taskies reminder.
//! Recognition does not imply ownership. An unrecognized child stays opaque.

use std::collections::{BTreeSet, HashSet};

use taskies_domain::model::MAX_BEFORE;
use taskies_domain::{Reminder, Task};

use crate::ical::{Component, Property, When, parse, zone};
use crate::mapping::Mapping;

#[cfg(test)]
#[path = "../../tests/support/alarm.rs"]
mod tests;

/// Inspect one observed task resource for delivery on this device. These reminders
/// are never inserted into the task or written back. An ambiguous master, unmatched
/// UID or missing local sync record does not establish a source for notifications.
pub fn display_reminders(ics: &str, task_id: &str) -> Vec<Reminder> {
    let Ok(calendar) = parse(ics) else {
        return Vec::new();
    };
    unique_master(&calendar, task_id)
        .into_iter()
        .flat_map(read)
        .map(|(_, reminder)| reminder)
        .collect()
}

fn unique_master<'a>(calendar: &'a Component, task_id: &str) -> Option<&'a Component> {
    if !calendar.is("VCALENDAR") || task_id.is_empty() {
        return None;
    }
    let mut masters = calendar
        .components
        .iter()
        .filter(|child| child.is("VTODO") && child.property("RECURRENCE-ID").is_none());
    let todo = masters.next()?;
    if masters.next().is_some()
        || todo.properties.iter().filter(|p| p.is("UID")).count() != 1
        || todo.text("UID").is_none_or(|value| value.trim() != task_id)
    {
        return None;
    }
    Some(todo)
}

/// Direct children only. Keep each original component, including duplicate triggers.
fn read(todo: &Component) -> impl Iterator<Item = (&Component, Reminder)> {
    let start = anchor(todo, "DTSTART");
    let end = anchor(todo, "DUE");
    todo.components.iter().filter_map(move |alarm| {
        let reminder = display(alarm)?;
        let anchored = if reminder == Reminder::AtStart {
            start
        } else {
            end
        };
        anchored.then_some((alarm, reminder))
    })
}

fn anchor(todo: &Component, name: &str) -> bool {
    if !todo.is("VTODO")
        || todo.property("RECURRENCE-ID").is_some()
        || (name == "DUE" && todo.property("DURATION").is_some())
    {
        return false;
    }
    let mut dates = todo.properties.iter().filter(|p| p.is(name));
    let Some(date) = dates.next() else {
        return false;
    };
    if dates.next().is_some() || date.value.trim() != date.value {
        return false;
    }
    let Some((kind, tzid)) = parameters(date, "TZID") else {
        return false;
    };
    match When::read(date) {
        Some(When::Date(_)) => kind.eq_ignore_ascii_case("DATE") && tzid.is_empty(),
        Some(when) => {
            let valid_zone = match when {
                When::Zoned(_, id) => zone(&id).is_some(),
                _ => tzid.is_empty(),
            };
            // When::read clamps leap seconds. Reject invalid larger seconds before mapping.
            let seconds = date.value.get(13..15).and_then(|s| s.parse::<u8>().ok());
            valid_zone
                && (kind.is_empty() || kind.eq_ignore_ascii_case("DATE-TIME"))
                && seconds.is_some_and(|s| s <= 60)
        }
        None => false,
    }
}

/// Only VALUE and one named parameter, each at most once with a single nonempty value.
fn parameters<'a>(property: &'a Property, other: &str) -> Option<(&'a str, &'a str)> {
    let (mut kind, mut detail) = ("", "");
    for param in &property.params {
        let [value] = param.values.as_slice() else {
            return None;
        };
        if value.is_empty() {
            return None;
        }
        if param.name.eq_ignore_ascii_case("VALUE") && kind.is_empty() {
            kind = value;
        } else if param.name.eq_ignore_ascii_case(other) && detail.is_empty() {
            detail = value;
        } else {
            return None;
        }
    }
    Some((kind, detail))
}

fn display(alarm: &Component) -> Option<Reminder> {
    let marked = alarm.property(MARKER).is_some();
    if !alarm.is("VALARM")
        || !alarm.components.is_empty()
        || alarm.properties.len() != 3 + usize::from(marked)
    {
        return None;
    }
    let action = alarm.property("ACTION")?;
    let description = alarm.property("DESCRIPTION")?;
    let trigger = alarm.property("TRIGGER")?;
    if !action.params.is_empty()
        || !action.value.eq_ignore_ascii_case("DISPLAY")
        || !description.params.is_empty()
        || !description_text(&description.value)
    {
        return None;
    }
    let (kind, related) = parameters(trigger, "RELATED")?;
    if !kind.is_empty() && !kind.eq_ignore_ascii_case("DURATION") {
        return None;
    }
    let minutes = before(&trigger.value)?;
    if related.eq_ignore_ascii_case("END") {
        return Some(if minutes == 0 {
            Reminder::AtDue
        } else {
            Reminder::BeforeDue { minutes }
        });
    }
    // Without RELATED the anchor is START, even on a task with only a due date.
    (minutes == 0 && (related.is_empty() || related.eq_ignore_ascii_case("START")))
        .then_some(Reminder::AtStart)
}

/// Do not claim malformed TEXT or normalize another client's description.
fn description_text(value: &str) -> bool {
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' if !matches!(chars.next(), Some('\\' | 'n' | 'N' | ',' | ';')) => return false,
            ',' | ';' => return false,
            c if c.is_ascii_control() && c != '\t' => return false,
            _ => {}
        }
    }
    !value.trim().is_empty()
}

/// RFC 5545 §3.3.6. No months, fractions, mixed weeks, rounding or arithmetic overflow.
fn before(value: &str) -> Option<u32> {
    let unsigned = value.strip_prefix(['-', '+']).unwrap_or(value);
    let body = unsigned.strip_prefix(['P', 'p'])?;
    let minutes = if let Some(weeks) = body.strip_suffix(['W', 'w']) {
        number(weeks)?.checked_mul(7 * 24 * 60)?
    } else if let Some((days, time)) = body.split_once(['T', 't']) {
        let days = if days.is_empty() {
            0
        } else {
            number(days.strip_suffix(['D', 'd'])?)?
        };
        days.checked_mul(24 * 60)?.checked_add(clock(time)?)?
    } else {
        number(body.strip_suffix(['D', 'd'])?)?.checked_mul(24 * 60)?
    };
    (minutes == 0 || (value.starts_with('-') && minutes <= MAX_BEFORE)).then_some(minutes)
}

fn number(text: &str) -> Option<u32> {
    if !text.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn clock(text: &str) -> Option<u32> {
    if text.is_empty() {
        return None;
    }
    let hours = text.split_once(['H', 'h']);
    let (h, rest) = hours.unwrap_or(("0", text));
    let (m, tail) = match rest.split_once(['M', 'm']) {
        Some(parts) => parts,
        // RFC 5545 permits seconds after hours only if minutes are present.
        None if hours.is_some() && !rest.is_empty() => return None,
        None => ("0", rest),
    };
    let seconds = if tail.is_empty() {
        0
    } else {
        number(tail.strip_suffix(['S', 's'])?)?
    };
    if seconds % 60 != 0 {
        return None;
    }
    number(h)?
        .checked_mul(60)?
        .checked_add(number(m)?)?
        .checked_add(seconds / 60)
}

const MARKER: &str = "X-TASKIES-REMINDER";
const DESCRIPTION: &str = "Taskies reminder";

/// The marker also identifies the original trigger. If another client changes the trigger,
/// description or structure, that alarm no longer belongs to this editor.
fn marker(reminder: Reminder) -> Option<String> {
    match reminder {
        Reminder::AtStart => Some("START".into()),
        Reminder::AtDue => Some("DUE".into()),
        Reminder::BeforeDue {
            minutes: minutes @ 1..=MAX_BEFORE,
        } => Some(format!("BEFORE-{minutes}")),
        Reminder::AtDateTime { .. }
        | Reminder::Interval { .. }
        | Reminder::Overdue
        | Reminder::BeforeDue { .. } => None,
    }
}

fn owned(alarm: &Component, value: Reminder) -> bool {
    alarm.property(MARKER).is_some_and(|property| {
        property.params.is_empty() && marker(value).as_deref() == Some(property.value.as_str())
    }) && alarm.text("DESCRIPTION").as_deref() == Some(DESCRIPTION)
}

fn create(value: Reminder) -> Option<Component> {
    let key = marker(value)?;
    let anchor = if value == Reminder::AtStart {
        "START"
    } else {
        "END"
    };
    let duration = match value {
        Reminder::BeforeDue { minutes } => format!("-PT{minutes}M"),
        _ => "PT0S".to_owned(),
    };
    Some(
        Component::new("VALARM")
            .push(Property::new("ACTION", "DISPLAY"))
            .push(Property::new("TRIGGER", duration).param("RELATED", anchor))
            .push(Property::new("DESCRIPTION", DESCRIPTION))
            .push(Property::new(MARKER, key)),
    )
}

fn timed(todo: &Component, value: Reminder) -> bool {
    let field = if value == Reminder::AtStart {
        "DTSTART"
    } else {
        "DUE"
    };
    anchor(todo, field)
        && !matches!(
            todo.property(field).and_then(When::read),
            Some(When::Date(_))
        )
}

/// Compare the final anchors with the observed resource. A timed alarm must not become
/// a midnight alarm, and temporarily clearing a time must not publish a private reminder.
pub(super) fn edits(calendar: &Component, task: &Task, mapping: &Mapping) -> Vec<Reminder> {
    let Some(todo) = unique_master(calendar, &task.id) else {
        return Vec::new();
    };
    let mut edits = mapping
        .reminder_edits
        .get(&task.id)
        .cloned()
        .unwrap_or_default();
    for &value in &task.reminders {
        let date = match value {
            Reminder::AtStart => task.start,
            Reminder::AtDue | Reminder::BeforeDue { .. } => task.due,
            Reminder::AtDateTime { .. } | Reminder::Interval { .. } | Reminder::Overdue => continue,
        };
        if date.and_then(|date| date.time).is_none() && timed(todo, value) {
            edits.push(value);
        }
    }
    edits
}

#[derive(Default)]
pub(super) struct Changes {
    pub remove: BTreeSet<usize>,
    pub append: Vec<Component>,
}

/// Only touched triggers participate. A matching alarm from another client already provides
/// delivery and never becomes ours, even if a local reminder is later deleted.
pub(super) fn changes(todo: &Component, task: &Task, edits: &[Reminder]) -> Changes {
    let mut changes = Changes::default();
    let mut present = HashSet::new();
    for (index, child) in todo.components.iter().enumerate() {
        let Some(value) = display(child) else {
            continue;
        };
        if edits.contains(&value)
            && owned(child, value)
            && (!task.reminders.contains(&value) || !timed(todo, value))
        {
            changes.remove.insert(index);
        } else {
            present.insert(value);
        }
    }
    for &value in &task.reminders {
        if edits.contains(&value)
            && present.insert(value)
            && timed(todo, value)
            && let Some(alarm) = create(value)
        {
            changes.append.push(alarm);
        }
    }
    changes
}
