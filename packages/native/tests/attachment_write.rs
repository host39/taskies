use serde_json::json;
use taskies_native::Store;
use taskies_native::store::{BlobBatch, Change, StoreError};

#[test]
fn publishes_staged_files_with_their_records_or_keeps_the_previous_bytes() {
    let store = Store::memory().expect("store");
    store.put_blob("one", b"previous").expect("original bytes");
    store.stage_blob("restore", "one", b"first").expect("stage");
    let batch = BlobBatch {
        id: "restore".to_owned(),
        attachments: vec!["one".to_owned(), "two".to_owned()],
    };
    let change = || {
        serde_json::from_value::<Change>(json!({
            "attachments": { "put": [{ "id": "one" }, { "id": "two" }] }
        }))
        .expect("change")
    };

    assert!(matches!(
        store.write_sync(change(), None, None, Some(&batch)),
        Err(StoreError::AttachmentStaging)
    ));
    assert_eq!(
        store.blob("one").expect("previous bytes"),
        Some(b"previous".to_vec())
    );
    assert!(store.blob("two").expect("missing bytes").is_none());
    assert!(store.load(&["attachments"]).expect("load")["attachments"].is_empty());

    store
        .stage_blob("restore", "two", b"second")
        .expect("stage");
    store
        .write_sync(change(), None, None, Some(&batch))
        .expect("save");
    assert_eq!(
        store.blob("one").expect("first file"),
        Some(b"first".to_vec())
    );
    assert_eq!(
        store.blob("two").expect("second file"),
        Some(b"second".to_vec())
    );
    assert_eq!(
        store.load(&["attachments"]).expect("load")["attachments"].len(),
        2
    );
}

#[test]
fn caches_downloads_only_while_the_attachment_still_matches() {
    let store = Store::memory().expect("store");
    let change = |sha256| {
        serde_json::from_value::<Change>(json!({
            "attachments": { "put": [{ "id": "one", "sha256": sha256 }] }
        }))
        .expect("change")
    };
    store.write(change("old")).expect("initial record");
    assert!(store.cache_blob("one", b"old", "old").expect("cache"));
    store.write(change("new")).expect("changed record");
    assert!(
        !store
            .cache_blob("one", b"stale", "old")
            .expect("stale download")
    );
    assert!(
        store
            .cache_blob("one", b"new", "new")
            .expect("new download")
    );
    assert_eq!(
        store.blob("one").expect("latest bytes"),
        Some(b"new".to_vec())
    );
}
