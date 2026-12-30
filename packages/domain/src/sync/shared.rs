//! What the members of a shared list see of its records, and what stays with its owner
//! (`docs/sync.md`, "Shared Lists"). The server splits plaintext records with this, and the apps
//! the encrypted ones, which the server cannot read.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::model::{Project, ReminderMode, Section, Task};
use crate::sync::Kind;

/// The kinds a shared list holds. Everything else, time entries and attachments included, stays
/// in the account that made it.
pub fn shareable(kind: Kind) -> bool {
    matches!(kind, Kind::Projects | Kind::Sections | Kind::Tasks)
}

/// The list a readable record belongs to.
pub fn list_of(kind: Kind, data: &Value) -> Option<&str> {
    let field = match kind {
        Kind::Projects => "id",
        Kind::Sections | Kind::Tasks => "projectId",
        _ => return None,
    };
    data.get(field).and_then(Value::as_str)
}

/// A record of a shared list as its members get it: the known fields without the owner's private
/// ones. Labels are the owner's records, reminders ring for one person, and links name other
/// servers. `None` for a record that is not one of a list.
pub fn member_view(kind: Kind, data: &Value) -> Option<Value> {
    let view = match kind {
        Kind::Tasks => serde_json::to_value(shared_task(parse(data)?)),
        Kind::Sections => serde_json::to_value(shared_section(parse(data)?)),
        Kind::Projects => serde_json::to_value(shared_project(parse(data)?)),
        _ => return None,
    };
    view.ok()
}

// Exhaustive patterns force each new field to be classified before it can be shared.
// Returning the existing structs preserves their wire names and defaults.
pub(crate) fn shared_task(row: Task) -> Task {
    let Task {
        id,
        source_id,
        project_id,
        section_id,
        parent_id,
        title,
        notes,
        due,
        start,
        recurrence,
        priority,
        estimate_minutes,
        completed_at,
        order,
        created_at,
        updated_at,
        labels: _,
        reminders: _,
        reminder_mode: _,
        links: _,
    } = row;
    Task {
        id,
        source_id,
        project_id,
        section_id,
        parent_id,
        title,
        notes,
        due,
        start,
        recurrence,
        priority,
        estimate_minutes,
        completed_at,
        order,
        created_at,
        updated_at,
        labels: Vec::new(),
        reminders: Vec::new(),
        reminder_mode: ReminderMode::default(),
        links: Vec::new(),
    }
}

pub(crate) fn shared_project(row: Project) -> Project {
    let Project {
        id,
        source_id,
        name,
        color,
        order,
        created_at,
        updated_at,
        parent_id: _,
        inbox: _,
        defaults: _,
        account: _,
        links: _,
    } = row;
    Project {
        id,
        source_id,
        name,
        color,
        order,
        created_at,
        updated_at,
        parent_id: None,
        inbox: false,
        defaults: None,
        account: None,
        links: Vec::new(),
    }
}

fn shared_section(row: Section) -> Section {
    let Section {
        id,
        source_id,
        project_id,
        name,
        order,
        created_at,
        updated_at,
    } = row;
    Section {
        id,
        source_id,
        project_id,
        name,
        order,
        created_at,
        updated_at,
    }
}

/// A record of a shared list in two parts.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Parts {
    /// What the members see ([`member_view`]).
    pub shared: Value,
    /// The fields whose values only the owner sees.
    pub own: Map<String, Value>,
}

/// Splits a record of a shared list; `None` for a record that is not one of a list.
pub fn split(kind: Kind, data: &Value) -> Option<Parts> {
    let shared = member_view(kind, data)?;
    let own = data
        .as_object()?
        .iter()
        .filter(|(field, value)| shared.get(*field) != Some(value))
        .map(|(field, value)| (field.clone(), value.clone()))
        .collect();
    Some(Parts { shared, own })
}

/// The record that [`split`] took apart.
pub fn join(parts: Parts) -> Value {
    let Parts { mut shared, own } = parts;
    if let Value::Object(fields) = &mut shared {
        fields.extend(own);
    }
    shared
}

/// Opens the readable parts of a shared record. Only the authenticated owner's part may
/// contribute private fields, and both forms must name the envelope's record and list.
pub fn join_incoming(kind: Kind, id: &str, list: &str, mut parts: Parts) -> Result<Value, String> {
    kind.check_incoming(id, &parts.shared)?;
    if list_of(kind, &parts.shared) != Some(list) {
        return Err("The record belongs to a different list.".to_owned());
    }
    parts.shared = member_view(kind, &parts.shared)
        .ok_or_else(|| "The record is not supported in shared lists.".to_owned())?;
    let record = join(parts);
    kind.check_incoming(id, &record)?;
    if list_of(kind, &record) != Some(list) {
        return Err("The record belongs to a different list.".to_owned());
    }
    Ok(record)
}

fn parse<T: DeserializeOwned>(data: &Value) -> Option<T> {
    serde_json::from_value(data.clone()).ok()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn task() -> Value {
        json!({
            "id": "t1", "projectId": "p1", "title": "Buy milk", "labels": ["private"],
            "reminders": [{ "kind": "beforeDue", "minutes": 5 }],
            "links": [{ "app": "habits", "server": "https://habits.example.com", "id": "h1" }],
            "occurrenceReceipt": { "secret": true }, "createdAt": 1, "updatedAt": 2,
        })
    }

    #[test]
    fn members_get_a_task_without_the_owners_private_fields() {
        let mut data = task();
        data.as_object_mut().expect("object").remove("reminders");
        let view = member_view(Kind::Tasks, &data).expect("task");
        assert_eq!(view["title"], "Buy milk");
        assert_eq!(view["labels"], json!([]));
        for field in ["reminders", "reminderMode", "links", "occurrenceReceipt"] {
            assert!(view.get(field).is_none(), "{field}");
        }
    }

    #[test]
    fn members_get_a_list_without_its_place_among_the_owners_lists() {
        let project = json!({
            "id": "p1", "name": "Groceries", "parentId": "home", "color": "red",
            "createdAt": 1, "updatedAt": 2,
        });
        let view = member_view(Kind::Projects, &project).expect("project");
        assert_eq!(view["parentId"], Value::Null);
        assert_eq!(view["name"], "Groceries");
    }

    #[test]
    fn the_parts_make_the_whole_record_again() {
        let parts = split(Kind::Tasks, &task()).expect("task");
        assert_eq!(
            parts.shared,
            member_view(Kind::Tasks, &task()).expect("task")
        );
        let fields: Vec<&str> = parts.own.keys().map(String::as_str).collect();
        assert_eq!(
            fields,
            ["labels", "links", "occurrenceReceipt", "reminders"]
        );
        let joined = join(parts);
        for (field, value) in task().as_object().expect("object") {
            assert_eq!(&joined[field], value, "{field}");
        }
        assert!(split(Kind::Labels, &json!({ "id": "l1" })).is_none());
    }

    #[test]
    fn other_kinds_are_never_shared() {
        for kind in Kind::ALL {
            let shared = matches!(kind, Kind::Projects | Kind::Sections | Kind::Tasks);
            assert_eq!(shareable(kind), shared);
            let data = json!({ "id": "x", "projectId": "p1", "taskId": "t1" });
            assert_eq!(list_of(kind, &data).is_some(), shared);
        }
    }
}
