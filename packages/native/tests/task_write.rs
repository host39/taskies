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
    let expected = Change::from([("tasks".into(), expected)]);
    second
        .write_sync(
            Change::from([("tasks".into(), row(new.clone()))]),
            Some(&expected),
            None,
            None,
        )
        .expect("complete the original occurrence");

    let stale = Change::from([
        ("tasks".into(), row(json!({"id": "task", "completedAt": 3}))),
        ("meta".into(), row(json!({"id": "cursor", "seq": 10}))),
        ("outbox".into(), row(json!({"id": "outbox", "version": 1}))),
    ]);
    assert!(matches!(
        first.write_sync(stale, Some(&expected), None, None),
        Err(StoreError::StaleRecordWrite)
    ));

    let saved = second
        .load(&["tasks", "meta", "outbox"])
        .expect("saved data");
    let current: serde_json::Value =
        serde_json::from_str(saved["tasks"][0].get()).expect("saved task");
    assert_eq!(current, new);
    assert!(
        !saved["meta"]
            .iter()
            .any(|entry| entry.get().contains("cursor"))
    );
    assert!(saved["outbox"].is_empty());

    assert!(matches!(
        first.write_sync(
            Change::from([(
                "tasks".into(),
                row(json!({"id": "task", "title": "Replacement"}))
            )]),
            Some(&Change::from([(
                "tasks".into(),
                Rows {
                    put: Vec::new(),
                    delete: vec!["task".into()],
                }
            )])),
            None,
            None,
        ),
        Err(StoreError::StaleRecordWrite)
    ));
}

#[test]
fn a_newer_project_prevents_a_stale_rename_and_outbox_write() {
    let folder = tempfile::tempdir().expect("folder");
    let path = folder.path().join("workspace.sqlite3");
    let author = Store::open(&path).expect("first connection");
    let other = Store::open(&path).expect("second connection");
    let old = json!({"id": "project", "name": "Saved"});
    let newer = json!({"id": "project", "name": "Saved", "defaults": {"priority": 2}});
    author
        .write(Change::from([("projects".into(), row(old.clone()))]))
        .expect("initial project");
    let expected = Change::from([("projects".into(), row(old))]);
    author
        .write(Change::from([("projects".into(), row(newer.clone()))]))
        .expect("updated project");

    let stale = Change::from([
        (
            "projects".into(),
            row(json!({"id": "project", "name": "Stale rename"})),
        ),
        (
            "outbox".into(),
            row(json!({"id": "project-edit", "version": 1})),
        ),
    ]);
    assert!(matches!(
        other.write_sync(stale, Some(&expected), None, None),
        Err(StoreError::StaleRecordWrite)
    ));
    let saved = other
        .load(&["projects", "outbox"])
        .expect("current records");
    assert_eq!(
        saved["projects"][0].get(),
        to_raw_value(&newer).unwrap().get()
    );
    assert!(saved["outbox"].is_empty());
}
