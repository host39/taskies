//! What stays with the owner when a list is shared.

use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use taskies_domain::model::{Project, Section, Task};

use crate::domains::sync::Kind;

/// The fields of a task that belong to its owner alone: labels are the owner's records,
/// reminders ring for one person, and links name other servers.
const PRIVATE: [&str; 4] = ["labels", "reminders", "reminderMode", "links"];

/// The kinds a shared list holds. Everything else, time entries and attachments included, stays
/// in the account that made it.
pub fn shareable(kind: Kind) -> bool {
    matches!(kind, Kind::Projects | Kind::Sections | Kind::Tasks)
}

/// The list a plaintext record belongs to.
pub fn list_of(kind: Kind, data: &Value) -> Option<&str> {
    let field = match kind {
        Kind::Projects => "id",
        Kind::Sections | Kind::Tasks => "projectId",
        _ => return None,
    };
    data.get(field).and_then(Value::as_str)
}

/// A record of a shared list as its members get it: the known fields without the owner's private
/// ones. `None` for a record that is not one of a list.
pub fn member_view(kind: Kind, data: &Value) -> Option<Value> {
    let view = match kind {
        Kind::Tasks => {
            let mut task = parse::<Task>(data)?;
            task.labels.clear();
            task.reminders.clear();
            task.reminder_mode = Default::default();
            task.links.clear();
            serde_json::to_value(task)
        }
        Kind::Sections => serde_json::to_value(parse::<Section>(data)?),
        Kind::Projects => {
            let mut project = parse::<Project>(data)?;
            project.parent_id = None;
            project.inbox = false;
            project.defaults = None;
            project.account = None;
            project.links.clear();
            serde_json::to_value(project)
        }
        _ => return None,
    };
    view.ok()
}

/// What the owner's account stores of a member's change: the known fields, with the owner's
/// private ones as they were, so a member can neither read, change nor clear them. `None` for data
/// that is not a record of a list.
pub fn member_change(kind: Kind, sent: &Value, current: Option<&Value>) -> Option<Value> {
    let mut data = member_view(kind, sent)?;
    let (Kind::Tasks, Value::Object(fields)) = (kind, &mut data) else {
        return Some(data);
    };
    for field in PRIVATE {
        match current.and_then(|current| current.get(field)) {
            Some(value) => fields.insert(field.to_owned(), value.clone()),
            None => fields.remove(field),
        };
    }
    fields.entry("labels").or_insert_with(|| json!([]));
    Some(data)
}

fn parse<T: DeserializeOwned>(data: &Value) -> Option<T> {
    serde_json::from_value(data.clone()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task() -> Value {
        json!({
            "id": "t1", "projectId": "p1", "title": "Buy milk", "labels": ["private"],
            "reminders": [{ "kind": "before", "minutes": 5 }],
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
    fn a_member_cannot_change_private_fields() {
        let mut sent = task();
        sent["title"] = json!("New");
        sent["labels"] = json!(["mine"]);
        sent["links"] = json!([]);
        sent["unknown"] = json!("x");
        sent.as_object_mut().expect("object").remove("reminders");
        let change = member_change(Kind::Tasks, &sent, Some(&task())).expect("task");
        assert_eq!(change["title"], "New");
        assert!(change.get("unknown").is_none());
        for field in ["labels", "reminders", "links"] {
            assert_eq!(change[field], task()[field], "{field}");
        }
        let created = member_change(Kind::Tasks, &sent, None).expect("task");
        assert_eq!(created["labels"], json!([]));
        assert!(created.get("reminders").is_none() && created.get("links").is_none());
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
