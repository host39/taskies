use serde_json::{
    json,
    value::{RawValue, to_raw_value},
};
use taskies_native::{
    Store, StoreError,
    store::{Change, Rows},
};

fn row(value: serde_json::Value) -> Rows {
    Rows {
        put: vec![to_raw_value(&value).expect("record JSON")],
        delete: Vec::new(),
    }
}

#[test]
fn a_newer_task_prevents_the_entire_stale_write() {
    let folder = tempfile::tempdir().expect("folder");
    let path = folder.path().join("workspace.sqlite3");
    let first = Store::open(&path).expect("first connection");
    let second = Store::open(&path).expect("second connection");
    let old = r#"{"id":"task","due":{"date":"2026-12-10","time":null}}"#;
    let new = json!({"id": "task", "due": {"date": "2026-12-11"}});
    first
        .write(Change::from([(
            "tasks".into(),
            Rows {
                put: vec![RawValue::from_string(old.into()).expect("original record")],
                delete: Vec::new(),
            },
        )]))
        .expect("old task");
    let loaded = first.load(&["tasks"]).expect("load the original row");
    assert_eq!(loaded["tasks"][0].get(), old);
    let parsed: serde_json::Value =
        serde_json::from_str(loaded["tasks"][0].get()).expect("decode an IPC record");
    let expected = row(json!({"due": parsed["due"], "id": parsed["id"]}));
    // A round trip through the client may change key order without changing a field's value.
    assert_ne!(expected.put[0].get(), old);
    second
        .write_if_tasks_match(
            Change::from([("tasks".into(), row(new.clone()))]),
            Some(&expected),
        )
        .expect("complete the original occurrence");

    let stale = Change::from([
        ("tasks".into(), row(json!({"id": "task", "completedAt": 3}))),
        ("meta".into(), row(json!({"id": "cursor", "seq": 10}))),
        ("outbox".into(), row(json!({"id": "outbox", "version": 1}))),
    ]);
    assert!(matches!(
        first.write_if_tasks_match(stale, Some(&expected)),
        Err(StoreError::StaleTaskWrite)
    ));

    let saved = second
        .load(&["tasks", "meta", "outbox"])
        .expect("saved data");
    let current: serde_json::Value =
        serde_json::from_str(saved["tasks"][0].get()).expect("saved task");
    assert_eq!(current, new);
    assert!(saved["meta"].is_empty());
    assert!(saved["outbox"].is_empty());

    assert!(matches!(
        first.write_if_tasks_match(
            Change::from([(
                "tasks".into(),
                row(json!({"id": "task", "title": "Replacement"}))
            )]),
            Some(&Rows {
                put: Vec::new(),
                delete: vec!["task".into()],
            }),
        ),
        Err(StoreError::StaleTaskWrite)
    ));
}
