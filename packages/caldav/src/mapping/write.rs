use jiff::civil::DateTime;
use jiff::tz::TimeZone;
use taskies_domain::commands::calendar_title;
use taskies_domain::recurrence::to_rrule;
use taskies_domain::{Due, Recurrence, Task};

use crate::error::CaldavError;
use crate::ical::{
    Component, Property, When, escape, format_utc, millis, parse, print, unescape, vtimezone, zone,
};
use crate::mapping::fields::{
    APPLE_SORT_ORDER, TASKIES_SORT_ORDER, apple_sort_order, categories, completed, due,
    encode_priority, is_parent, priority, recurrence, same_second, sort_order,
};
use crate::mapping::{Mapping, alarm, label_key, master};

/// `PRODID` of calendar objects Taskies creates.
const PRODID: &str = "-//Taskies//Taskies//EN";

/// Merges `task` into the calendar object it was read from (`ics`), or makes a new one.
///
/// Only properties whose Taskies value differs from the task are rewritten; every other line,
/// component and parameter stays as it was. When nothing differs, `ics` comes back unchanged,
/// byte for byte, so the caller can skip the upload. A recurring task that was completed in
/// Taskies has already moved to its next due date (`tree::complete`), so it is written open
/// with the new `DUE`, never as `STATUS:COMPLETED`.
pub fn write(ics: Option<&str>, task: &Task, mapping: &Mapping) -> Result<String, CaldavError> {
    let mut calendar = match ics {
        Some(text) => parse(text)?,
        None => Component::new("VCALENDAR")
            .push(Property::new("VERSION", "2.0"))
            .push(Property::new("PRODID", PRODID)),
    };
    let fresh = ics.is_none();
    let index = master(&calendar).unwrap_or_else(|| {
        calendar.components.push(Component::new("VTODO"));
        calendar.components.len() - 1
    });
    let edits = if fresh {
        task.reminders.clone()
    } else {
        alarm::edits(&calendar, task, mapping)
    };
    let user = mapping.time_zone();
    let mut edit = Edit {
        todo: &mut calendar.components[index],
        changed: fresh,
    };
    edit.content(task, mapping, user.as_ref(), fresh);
    if !edits.is_empty() {
        let changes = alarm::changes(edit.todo, task, &edits);
        if !edit.changed && (!changes.remove.is_empty() || !changes.append.is_empty()) {
            return crate::ical::edit_children(
                ics.unwrap_or_default(),
                index,
                &changes.remove,
                &changes.append,
            );
        }
        for removed in changes.remove.into_iter().rev() {
            edit.todo.components.remove(removed);
        }
        edit.todo.components.extend(changes.append);
    }
    if !edit.changed {
        return Ok(ics.unwrap_or_default().to_owned());
    }
    edit.stamps(task, mapping, fresh);
    let zones = new_zones(&calendar.components[index]);
    add_zones(&mut calendar, index, zones);
    Ok(print(&calendar))
}

struct Edit<'a> {
    todo: &'a mut Component,
    changed: bool,
}

impl Edit<'_> {
    fn content(&mut self, task: &Task, mapping: &Mapping, user: Option<&TimeZone>, fresh: bool) {
        let id = task.id.clone();
        self.set(
            |property| property.is("UID"),
            Some(Property::new("UID", escape(&task.id))),
            |found| unescape(&found[0].value).trim() == id,
        );
        let title = task.title.trim();
        if fresh || calendar_title(&self.todo.text("SUMMARY").unwrap_or_default()) != title {
            self.set(
                |property| property.is("SUMMARY"),
                Some(Property::new("SUMMARY", escape(title))),
                |_| false,
            );
        }
        let notes = task.notes.clone();
        self.set(
            |property| property.is("DESCRIPTION"),
            (!notes.is_empty()).then(|| Property::new("DESCRIPTION", escape(&notes))),
            |found| unescape(&found[0].value) == notes,
        );
        self.date("DUE", task.due, user, mapping.zone.as_deref());
        self.date("DTSTART", task.start, user, mapping.zone.as_deref());
        self.rule(task);
        self.set(
            |property| property.is("PRIORITY"),
            encode_priority(task.priority)
                .map(|value| Property::new("PRIORITY", value.to_string())),
            |found| priority(Some(found[0])) == task.priority,
        );
        self.labels(task, mapping);
        let parent = task.parent_id.clone().filter(|parent| !parent.is_empty());
        self.set(
            is_parent,
            parent
                .as_deref()
                .map(|parent| Property::new("RELATED-TO", escape(parent))),
            |found| parent.as_deref() == Some(unescape(&found[0].value).trim()),
        );
        self.status(task, mapping, fresh);
        self.order(task, fresh);
    }

    /// `CREATED`, `LAST-MODIFIED` and `DTSTAMP`, written only when the content changed.
    fn stamps(&mut self, task: &Task, mapping: &Mapping, fresh: bool) {
        let created = task.created_at;
        if fresh || self.todo.property("CREATED").is_some() {
            self.set(
                |property| property.is("CREATED"),
                Some(Property::new("CREATED", format_utc(created))),
                |found| millis(found[0]).is_some_and(|at| same_second(at, created)),
            );
        }
        let modified = task.updated_at;
        self.set(
            |property| property.is("LAST-MODIFIED"),
            Some(Property::new("LAST-MODIFIED", format_utc(modified))),
            |found| millis(found[0]).is_some_and(|at| same_second(at, modified)),
        );
        let now = mapping.now;
        self.set(
            |property| property.is("DTSTAMP"),
            Some(Property::new("DTSTAMP", format_utc(now))),
            |found| millis(found[0]).is_some_and(|at| same_second(at, now)),
        );
    }

    /// Replaces the properties `matches` selects with `desired`, unless `same` says the
    /// ones there already hold the value. The first one keeps its position.
    fn set(
        &mut self,
        matches: impl Fn(&Property) -> bool,
        desired: Option<Property>,
        same: impl Fn(&[&Property]) -> bool,
    ) {
        let positions: Vec<usize> = (0..self.todo.properties.len())
            .filter(|&index| matches(&self.todo.properties[index]))
            .collect();
        if positions.is_empty() {
            if let Some(desired) = desired {
                self.todo.properties.push(desired);
                self.changed = true;
            }
            return;
        }
        let found: Vec<&Property> = positions
            .iter()
            .map(|&index| &self.todo.properties[index])
            .collect();
        if same(&found) {
            return;
        }
        for &index in positions.iter().skip(1).rev() {
            self.todo.properties.remove(index);
        }
        match desired {
            Some(desired) => self.todo.properties[positions[0]] = desired,
            None => {
                self.todo.properties.remove(positions[0]);
            }
        }
        self.changed = true;
    }

    fn date(
        &mut self,
        name: &str,
        value: Option<Due>,
        user: Option<&TimeZone>,
        zone_name: Option<&str>,
    ) {
        let existing = self.todo.property(name).and_then(When::read);
        let desired = value.map(|value| when(value, existing, user, zone_name));
        self.set(
            |property| property.is(name),
            desired.map(|desired| desired.write(name)),
            |found| due(found[0], user) == value,
        );
    }

    fn rule(&mut self, task: &Task) {
        let wanted = task
            .recurrence
            .as_ref()
            .and_then(|recurrence| Recurrence::new(&recurrence.rule, false).ok());
        let text = wanted.as_ref().and_then(|wanted| to_rrule(wanted).ok());
        let due = task.due;
        // The rule Taskies follows in an `RRULE`, as `read` sees it.
        let followed = |property: &Property| -> Option<String> {
            let found = recurrence(property)?;
            let timed = found.parse().ok()?.frequency.is_timed();
            let due = due?;
            (!timed || due.time.is_some()).then_some(found.rule)
        };
        if let (Some(wanted), Some(text)) = (wanted, text) {
            self.set(
                |property| property.is("RRULE"),
                Some(Property::new("RRULE", text)),
                |found| followed(found[0]).as_deref() == Some(wanted.rule.as_str()),
            );
        } else {
            // No supported recurrence: remove a rule Taskies follows, keep one it cannot.
            let Some(existing) = self.todo.property("RRULE") else {
                return;
            };
            if followed(existing).is_some() {
                self.set(|property| property.is("RRULE"), None, |_| false);
            }
        }
    }

    fn labels(&mut self, task: &Task, mapping: &Mapping) {
        let names: Vec<String> = task
            .labels
            .iter()
            .filter_map(|id| mapping.labels.iter().find(|label| &label.id == id))
            .map(|label| label.name.clone())
            .collect();
        let mut keys: Vec<String> = names.iter().map(|name| label_key(name)).collect();
        keys.sort();
        keys.dedup();
        let mut existing: Vec<String> = categories(self.todo)
            .iter()
            .map(|name| label_key(name))
            .collect();
        existing.sort();
        existing.dedup();
        let value: Vec<String> = names.iter().map(|name| escape(name)).collect();
        self.set(
            |property| property.is("CATEGORIES"),
            (!value.is_empty()).then(|| Property::new("CATEGORIES", value.join(","))),
            |_| existing == keys,
        );
    }

    fn status(&mut self, task: &Task, mapping: &Mapping, fresh: bool) {
        let done = task.completed_at;
        let was = completed(self.todo, mapping.now);
        let status = match done {
            Some(_) => Some("COMPLETED"),
            // An open task without `STATUS` is already open.
            None => (fresh || self.todo.property("STATUS").is_some()).then_some("NEEDS-ACTION"),
        };
        self.set(
            |property| property.is("STATUS"),
            status.map(|status| Property::new("STATUS", status)),
            |found| {
                let current = found[0].value.trim();
                done.is_some() == current.eq_ignore_ascii_case("COMPLETED")
            },
        );
        self.set(
            |property| property.is("COMPLETED"),
            done.map(|at| Property::new("COMPLETED", format_utc(at))),
            |found| {
                millis(found[0])
                    .zip(done)
                    .is_some_and(|(at, done)| same_second(at, done))
            },
        );
        if was.is_some() == done.is_some() {
            return;
        }
        // Some clients write a percentage: 100 when done, gone when reopened.
        let percent = self.todo.property("PERCENT-COMPLETE").is_some();
        if percent {
            self.set(
                |property| property.is("PERCENT-COMPLETE"),
                done.map(|_| Property::new("PERCENT-COMPLETE", "100")),
                |found| (found[0].value.trim() == "100") == done.is_some(),
            );
        }
    }

    fn order(&mut self, task: &Task, fresh: bool) {
        let previous = sort_order(self.todo);
        if !fresh && task.order == previous.unwrap_or_default() {
            return;
        }

        let apple = fresh || self.todo.property(APPLE_SORT_ORDER).is_some();
        let rounded = apple_sort_order(task.order);
        if apple {
            self.set(
                |property| property.is(APPLE_SORT_ORDER),
                Some(Property::new(APPLE_SORT_ORDER, rounded.to_string())),
                |found| found[0].value.trim().parse::<i64>() == Ok(rounded),
            );
        }
        let exact = !apple || task.order != rounded as f64;
        self.set(
            |property| property.is(TASKIES_SORT_ORDER),
            exact.then(|| Property::new(TASKIES_SORT_ORDER, task.order.to_string())),
            |found| exact && found[0].value.trim().parse::<f64>() == Ok(task.order),
        );
    }
}

/// The iCalendar form of a due or start date. A timed value keeps the form the server had:
/// its `TZID`, UTC, or floating; a new one uses the user's zone, or floating without one.
fn when(
    value: Due,
    existing: Option<When>,
    user: Option<&TimeZone>,
    zone_name: Option<&str>,
) -> When {
    let Some(time) = value.time else {
        return When::Date(value.date);
    };
    let local = value.date.to_datetime(time);
    let shift = |target: &TimeZone| {
        user.and_then(|user| local.to_zoned_datetime(user.clone()).ok())
            .map(|zoned| zoned.with_time_zone(target.clone()).datetime())
    };
    match existing {
        Some(When::Zoned(_, tzid)) => match zone(&tzid) {
            Some(source) => match shift(&source) {
                Some(shifted) => When::Zoned(shifted, tzid),
                None => When::Zoned(local, tzid),
            },
            None => When::Zoned(local, tzid),
        },
        // Without a user zone, `read` showed the UTC wall time, so it is written back as UTC.
        Some(When::Utc(_)) => When::Utc(shift(&TimeZone::UTC).unwrap_or(local)),
        Some(When::Floating(_)) => When::Floating(local),
        Some(When::Date(_)) | None => match (zone_name, user) {
            (Some("UTC" | "Etc/UTC"), Some(_)) => When::Utc(local),
            (Some(name), Some(_)) => When::Zoned(local, name.to_owned()),
            _ => When::Floating(local),
        },
    }
}

/// `TZID`s of `DUE` and `DTSTART` values this edit wrote, with the time each names.
fn new_zones(todo: &Component) -> Vec<(String, DateTime)> {
    todo.properties
        .iter()
        .filter(|property| property.raw.is_none() && (property.is("DUE") || property.is("DTSTART")))
        .filter_map(|property| match When::read(property)? {
            When::Zoned(local, tzid) => Some((tzid, local)),
            _ => None,
        })
        .collect()
}

/// Adds a `VTIMEZONE` before the task for each new `TZID` the calendar lacks.
fn add_zones(calendar: &mut Component, index: usize, zones: Vec<(String, DateTime)>) {
    let mut at = index;
    for (tzid, local) in zones {
        let exists = calendar.components.iter().any(|child| {
            child.is("VTIMEZONE") && child.text("TZID").is_some_and(|known| known.trim() == tzid)
        });
        let Some(source) = zone(&tzid) else {
            continue;
        };
        if !exists {
            calendar
                .components
                .insert(at, vtimezone(&tzid, &source, local));
            at += 1;
        }
    }
}
