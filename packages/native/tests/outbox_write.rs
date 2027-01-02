use serde_json::{Value, json, value::to_raw_value};
use taskies_native::{
    Store,
    store::{BlobBatch, Change, ReadScope, Rows},
};

fn put(value: Value) -> Rows {
    Rows {
        put: vec![to_raw_value(&value).expect("record JSON")],
        delete: Vec::new(),
    }
}

fn edit(title: &str) -> Change {
    Change::from([
        ("tasks".into(), put(json!({"id": "task", "title": title}))),
        (
            "outbox".into(),
            put(json!({"id": "pending", "version": -1})),
        ),
    ])
}

#[test]
fn the_sync_device_scope_keeps_the_revision_without_loading_tasks() {
    let store = Store::memory().expect("store");
    let revision = store
        .write_sync(edit("Pending edit"), None, None, None)
        .expect("write fixture")
        .expect("saved revision");
    let scope: ReadScope = serde_json::from_value(json!("sync")).expect("wire scope");
    let rows = serde_json::to_value(store.device_snapshot(scope).expect("sync read"))
        .expect("device JSON");
    assert!(rows.get("tasks").is_none());
    assert_eq!(rows["outbox"][0]["version"], revision);
    assert_eq!(
        rows["meta"],
        json!([{ "id": "device-store-revision", "seq": revision }])
    );
}

#[test]
fn an_older_acknowledgement_cannot_clear_newer_sqlite_work() {
    let folder = tempfile::tempdir().expect("folder");
    let path = folder.path().join("workspace.sqlite3");
    let first = Store::open(&path).expect("first connection");
    let second = Store::open(&path).expect("second connection");
    let outgoing = first
        .write_sync(edit("Earlier"), None, None, None)
        .expect("queue the first edit")
        .expect("first revision");
    let latest = second
        .write_sync(edit("Later"), None, None, None)
        .expect("queue the newer edit")
        .expect("newer revision");
    assert!(latest > outgoing);

    let settlement = Change::from([
        (
            "accounts".into(),
            put(json!({"id": "account", "state": {"cursor": 7}})),
        ),
        (
            "outbox".into(),
            Rows {
                put: vec![],
                delete: vec!["pending".into()],
            },
        ),
    ]);
    assert_eq!(
        first
            .write_sync(settlement, None, Some(outgoing), None)
            .expect("compare outbox snapshot"),
        None
    );
    let reopened = Store::open(&path).expect("reopen workspace");
    let saved = reopened
        .load(&["accounts", "tasks", "outbox"])
        .expect("read workspace");
    assert!(saved["accounts"].is_empty());
    assert_eq!(
        serde_json::from_str::<Value>(saved["tasks"][0].get()).expect("saved task")["title"],
        "Later"
    );
    assert_eq!(
        serde_json::from_str::<Value>(saved["outbox"][0].get()).expect("saved outbox")["version"],
        latest
    );
}

#[test]
fn an_interrupted_attachment_save_commits_neither_its_file_nor_its_queue_entry() {
    let folder = tempfile::tempdir().expect("folder");
    let path = folder.path().join("workspace.sqlite3");
    let first = Store::open(&path).expect("first connection");
    let second = Store::open(&path).expect("second connection");
    let prior = first
        .write_sync(edit("Before"), None, None, None)
        .expect("initial edit")
        .expect("initial revision");
    let batch = BlobBatch {
        id: "upload".into(),
        attachments: vec!["receipt".into()],
    };
    first
        .stage_blob(&batch.id, "receipt", b"receipt bytes")
        .expect("stage a file");
    let previous = second
        .write_sync(edit("Another tab"), None, None, None)
        .expect("write another edit")
        .expect("new revision");
    let attach = || {
        Change::from([
            ("attachments".into(), put(json!({"id": "receipt"}))),
            (
                "outbox".into(),
                put(json!({"id": "receipt-entry", "version": -1})),
            ),
        ])
    };
    assert_eq!(
        first
            .write_sync(attach(), None, Some(prior), Some(&batch))
            .expect("compare the earlier revision"),
        None
    );
    assert!(second.blob("receipt").expect("read blob").is_none());
    let saved = second.load(&["attachments", "outbox"]).expect("read rows");
    assert!(saved["attachments"].is_empty());
    assert_eq!(saved["outbox"].len(), 1);

    assert!(
        first
            .write_sync(attach(), None, Some(previous), Some(&batch))
            .expect("commit both parts")
            .is_some()
    );
    assert_eq!(
        second.blob("receipt").expect("read saved blob").as_deref(),
        Some(&b"receipt bytes"[..])
    );
    let saved = second.load(&["attachments", "outbox"]).expect("read rows");
    assert_eq!(saved["attachments"].len(), 1);
    assert_eq!(saved["outbox"].len(), 2);
}
