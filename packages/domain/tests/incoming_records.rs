use serde_json::{Map, json};
use taskies_domain::sync::{Kind, Parts, join_incoming};

fn task() -> serde_json::Value {
    json!({
        "id": "milk",
        "projectId": "groceries",
        "title": "Buy milk",
        "labels": ["errands"],
        "createdAt": 1,
        "updatedAt": 2
    })
}

#[test]
fn external_rows_have_the_expected_identity_and_fields() {
    assert!(Kind::Tasks.check_incoming("milk", &task()).is_ok());
    assert!(Kind::Tasks.check_incoming("bread", &task()).is_err());
    let mut invalid = task();
    invalid["labels"] = json!(17);
    assert!(Kind::Tasks.check_incoming("milk", &invalid).is_err());
}

#[test]
fn incoming_shared_labels_are_taken_from_the_owner_part() {
    let shared = task();
    let parts = Parts {
        shared: shared.clone(),
        own: Map::new(),
    };
    let received = join_incoming(Kind::Tasks, "milk", "groceries", parts).expect("valid task");
    assert_eq!(received["labels"], json!([]));
    let own = json!({ "labels": ["private"] });
    let parts = Parts {
        shared,
        own: own.as_object().expect("object").clone(),
    };
    let received = join_incoming(Kind::Tasks, "milk", "groceries", parts).expect("valid task");
    assert_eq!(received["labels"], json!(["private"]));
}
