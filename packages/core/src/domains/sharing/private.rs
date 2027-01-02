//! What stays with the owner when a list is shared. The server splits readable records itself
//! (`taskies_domain::sync::member_view`); encrypted ones come in two parts already.

use serde_json::{Value, json};
use taskies_domain::sync::{self, Kind};

/// The fields of a task that belong to its owner alone.
const PRIVATE: [&str; 4] = ["labels", "reminders", "reminderMode", "links"];
/// The owner's part of an encrypted record.
const OWN: &str = "own";

/// The list a record belongs to, as far as the server can tell: one that is encrypted for the
/// account alone names none.
pub fn list_of(kind: Kind, data: &Value) -> Option<&str> {
    if !taskies_crypto::claims_shared(data) {
        return sync::list_of(kind, data);
    }
    if !sync::shareable(kind) {
        return None;
    }
    data.get("list").and_then(Value::as_str)
}

/// The group whose key encrypts a record of a shared list; `None` for any other record.
pub fn group_of(data: &Value) -> Option<&str> {
    taskies_crypto::claims_shared(data)
        .then(|| data.get("group").and_then(Value::as_str))
        .flatten()
}

/// A record of a shared list as its members get it. `None` for a record that is not one of a
/// list.
pub fn member_view(kind: Kind, data: &Value) -> Option<Value> {
    if !taskies_crypto::claims_shared(data) {
        return sync::member_view(kind, data);
    }
    let mut data = data.clone();
    data.as_object_mut()?.remove(OWN);
    Some(data)
}

pub fn sealed_member_view(kind: Kind, data: &Value, group: &str, list: &str) -> Option<Value> {
    let member = member_view(kind, data)?;
    let shared = taskies_crypto::parse_shared(&member).ok()?;
    (shared.group == group && shared.list == list).then_some(member)
}

/// What the owner's account stores of a member's change: the known fields, with the owner's
/// private ones as they were, so a member can neither read, change nor clear them. `None` for data
/// that is not a record of a list.
pub fn member_change(kind: Kind, sent: &Value, current: Option<&Value>) -> Option<Value> {
    let mut data = member_view(kind, sent)?;
    if taskies_crypto::claims_shared(sent) {
        if let Some(own) = current.and_then(|current| current.get(OWN)) {
            data[OWN] = own.clone();
        }
        return Some(data);
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn task() -> Value {
        json!({
            "id": "t1", "projectId": "p1", "title": "Buy milk", "labels": ["private"],
            "reminders": [{ "kind": "beforeDue", "minutes": 5 }],
            "links": [{ "app": "habits", "server": "https://habits.example.com", "id": "h1" }],
            "createdAt": 1, "updatedAt": 2,
        })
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
    fn the_owners_part_of_an_encrypted_record_never_reaches_members() {
        let sealed = |shared: &str, own: Option<&str>| {
            let mut data = json!({ "list": "p1", "group": "g1", "shared": shared });
            if let Some(own) = own {
                data[OWN] = json!(own);
            }
            data
        };
        let stored = sealed("a", Some("mine"));
        assert_eq!(list_of(Kind::Tasks, &stored), Some("p1"));
        assert_eq!(list_of(Kind::Labels, &stored), None);
        assert_eq!(group_of(&stored), Some("g1"));
        assert_eq!(member_view(Kind::Tasks, &stored), Some(sealed("a", None)));
        let change = |sent: &Value, current| member_change(Kind::Tasks, sent, current);
        let forged = sealed("b", Some("forged"));
        assert_eq!(
            change(&forged, Some(&stored)),
            Some(sealed("b", Some("mine")))
        );
        assert_eq!(change(&forged, None), Some(sealed("b", None)));
    }
}
