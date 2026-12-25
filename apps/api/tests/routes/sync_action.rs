use super::*;

use serde_json::{Value, json};

fn select(body: Value) -> Result<Action, DomainError> {
    let request: SyncRequest = serde_json::from_value(body).unwrap();
    Action::try_from(request)
}

#[test]
fn ordinary_sync_defaults_the_cursor_and_keeps_changes() {
    assert!(
        matches!(select(json!({})), Ok(Action::Exchange { cursor: 0, push }) if push.is_empty())
    );
    let body =
        json!({"cursor": 14, "push": [{"kind":"tasks","id":"t","data":null,"updatedAt":20}]});
    assert!(
        matches!(select(body), Ok(Action::Exchange { cursor: 14, push }) if push.len() == 1 && push[0].id == "t")
    );
}

#[test]
fn paired_wire_fields_are_exclusive_in_legacy_error_order() {
    let target = json!({"id":"t","server":"https://plan.example","remoteId":"other"});
    let mut edit = target.clone();
    edit["base"] = json!(9);
    let field = |name: &str, value: Value| {
        let mut body = edit.clone();
        body[name] = value;
        body
    };
    let cases = [
        (
            "pairedCompletion",
            field("done", json!(false)),
            "a paired completion edit",
        ),
        (
            "pairedNotes",
            field("notes", json!("")),
            "a paired notes edit",
        ),
        (
            "pairedDeletionState",
            target.clone(),
            "one paired deletion request",
        ),
        (
            "pairedDelete",
            json!({"target":target,"base":9}),
            "one paired deletion request",
        ),
        (
            "pairedPlanning",
            field("planning", json!({"field":"priority","priority":2})),
            "a paired planning edit",
        ),
        (
            "pairedCreate",
            json!({"projectId":"p","title":"Read","server":"https://plan.example","peerUserId":"user","remoteId":"other"}),
            "a paired task creation",
        ),
        (
            "pairedLink",
            field("createdAt", json!(1)),
            "a paired task link",
        ),
        (
            "pairedTitle",
            field("title", json!("Read")),
            "a paired title edit",
        ),
    ];
    for (index, (name, value, description)) in cases.iter().enumerate() {
        let single = json!({(*name): value, "push":[], "cursor":null});
        let selected = match select(single.clone()).unwrap() {
            Action::Exchange { .. } => panic!("expected a paired action for {name}"),
            Action::Completion(_) => "pairedCompletion",
            Action::Notes(_) => "pairedNotes",
            Action::DeletionState(_) => "pairedDeletionState",
            Action::Delete(_) => "pairedDelete",
            Action::Planning(_) => "pairedPlanning",
            Action::Create(_) => "pairedCreate",
            Action::Link(_) => "pairedLink",
            Action::Title(_) => "pairedTitle",
        };
        assert_eq!(*name, selected);
        let mixed = |key: &str, other: Value| {
            let mut body = single.clone();
            body[key] = other;
            let error = select(body).unwrap_err();
            assert!(matches!(error, DomainError::Validation { .. }));
            assert_eq!(
                error.to_string(),
                format!("Send {description} by itself."),
                "{name} and {key}"
            );
        };
        mixed("cursor", json!(0));
        mixed(
            "push",
            json!([{"kind":"tasks","id":"t","data":null,"updatedAt":20}]),
        );
        for (other, value, _) in &cases[index + 1..] {
            mixed(other, value.clone());
        }
    }
}
