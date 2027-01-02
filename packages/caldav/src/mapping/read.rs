use serde::{Deserialize, Serialize};
use taskies_domain::commands::calendar_title;
use taskies_domain::model::NO_PRIORITY;
use taskies_domain::{Label, NewLabel, Recurrence, ReminderMode, Task};

use crate::error::CaldavError;
use crate::ical::{Component, millis, parse};
use crate::mapping::fields::{categories, completed, due, is_parent, priority, recurrence};
use crate::mapping::{Mapping, label_key, label_name, master};

/// A task read from a server, with what the device must store alongside it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    pub task: Task,
    /// Labels made for `CATEGORIES` that matched no label in `Mapping::labels`; store them
    /// with the task.
    pub labels: Vec<Label>,
    /// An `RRULE` Taskies cannot follow (see `docs/recurrence.md`), kept on the server as it
    /// is. The task shows no recurrence; the app should show the rule as read-only and not
    /// offer to change the repeat. `write` leaves it in place until a supported recurrence
    /// replaces it.
    #[cfg_attr(feature = "ts", ts(optional))]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<String>,
}

/// Reads the task of a calendar object.
///
/// `local` is the task's current copy on the device, if any: fields that CalDAV has no
/// place for (section, reminders, estimate, order without `X-APPLE-SORT-ORDER`, "repeat after
/// completion") keep their local values.
pub fn read(ics: &str, mapping: &Mapping, local: Option<&Task>) -> Result<Remote, CaldavError> {
    let calendar = parse(ics)?;
    let todo = master(&calendar)
        .map(|index| &calendar.components[index])
        .ok_or_else(|| CaldavError::calendar("the resource holds no task (VTODO)"))?;
    let zone = mapping.time_zone();
    let uid = todo.text("UID").unwrap_or_default();
    let id = match uid.trim() {
        "" => local.map(|task| task.id.clone()).unwrap_or_default(),
        uid => uid.to_owned(),
    };
    if id.is_empty() {
        return Err(CaldavError::calendar("the task has no UID"));
    }
    let created = todo.property("CREATED").and_then(millis);
    let modified = todo.property("LAST-MODIFIED").and_then(millis);
    let due = todo
        .property("DUE")
        .and_then(|property| due(property, zone.as_ref()));
    let (recurrence, rule) = repeat(todo, due.is_some_and(|due| due.time.is_some()), local);
    let (recurrence, rule) = if due.is_none() && recurrence.is_some() {
        // A recurring task needs a due date: keep the rule, read-only.
        (
            None,
            todo.property("RRULE").map(|rrule| rrule.value.clone()),
        )
    } else {
        (recurrence, rule)
    };
    let (labels, made) = labels(todo, mapping);
    let task = Task {
        source_id: local.and_then(|task| task.source_id.clone()),
        links: local.map(|task| task.links.clone()).unwrap_or_default(),
        id,
        project_id: mapping.project_id.clone(),
        section_id: local.and_then(|task| task.section_id.clone()),
        parent_id: todo
            .properties
            .iter()
            .find(|property| is_parent(property))
            .map(|property| crate::ical::unescape(&property.value).trim().to_owned())
            .filter(|parent| !parent.is_empty()),
        title: calendar_title(&todo.text("SUMMARY").unwrap_or_default()),
        notes: todo.text("DESCRIPTION").unwrap_or_default(),
        due,
        start: todo
            .property("DTSTART")
            .and_then(|property| crate::mapping::fields::due(property, zone.as_ref())),
        recurrence,
        priority: match todo.property("PRIORITY") {
            Some(property) => priority(Some(property)),
            None => NO_PRIORITY,
        },
        labels,
        reminders: local.map(|task| task.reminders.clone()).unwrap_or_default(),
        reminder_mode: local.map_or(ReminderMode::default(), |task| task.reminder_mode),
        estimate_minutes: local.and_then(|task| task.estimate_minutes),
        completed_at: completed(todo, modified.unwrap_or(mapping.now)),
        order: todo
            .property("X-APPLE-SORT-ORDER")
            .and_then(|property| property.value.trim().parse::<f64>().ok())
            .or_else(|| local.map(|task| task.order))
            .unwrap_or_default(),
        created_at: created
            .or_else(|| local.map(|task| task.created_at))
            .unwrap_or(mapping.now),
        updated_at: modified.or(created).unwrap_or(mapping.now),
    };
    Ok(Remote {
        task,
        labels: made,
        rule,
    })
}

/// The supported recurrence, or the text of an unsupported `RRULE`. "Repeat after
/// completion" is not in iCalendar, so it stays as the local task has it.
fn repeat(
    todo: &Component,
    timed: bool,
    local: Option<&Task>,
) -> (Option<Recurrence>, Option<String>) {
    let Some(property) = todo.property("RRULE") else {
        return (None, None);
    };
    let Some(mut found) = recurrence(property) else {
        return (None, Some(property.value.clone()));
    };
    let is_timed = found.parse().is_ok_and(|rule| rule.frequency.is_timed());
    if is_timed && !timed {
        return (None, Some(property.value.clone()));
    }
    if let Some(previous) = local.and_then(|task| task.recurrence.as_ref()) {
        found.from_completion = previous.from_completion;
    }
    (Some(found), None)
}

/// Label ids for the task's categories, and the labels made for unknown names.
fn labels(todo: &Component, mapping: &Mapping) -> (Vec<String>, Vec<Label>) {
    let mut ids = Vec::new();
    let mut made: Vec<Label> = Vec::new();
    for name in categories(todo) {
        let key = label_key(&name);
        let known = mapping
            .labels
            .iter()
            .chain(made.iter())
            .find(|label| label_key(&label.name) == key);
        let id = if let Some(label) = known {
            label.id.clone()
        } else {
            let new = NewLabel {
                name: label_name(&name),
                ..NewLabel::default()
            };
            let Ok(label) = new.create(label_id(&key), mapping.now) else {
                continue;
            };
            let id = label.id.clone();
            made.push(label);
            id
        };
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    (ids, made)
}

/// The id of a label made for a category: derived from the name, so every device that
/// reads the same category makes the same label.
pub(crate) fn label_id(key: &str) -> String {
    format!("caldav-{key}").chars().take(200).collect()
}
