use crate::store::credentials::{PREFIX, keyring, marker};
use crate::store::{Change, Rows, Store, StoreError, store_revision};
use rusqlite::params;
use serde_json::{Value, json, value::to_raw_value};

fn put(kind: &str, row: Value) -> Change {
    Change::from([(
        kind.into(),
        Rows {
            put: vec![to_raw_value(&row).unwrap()],
            ..Rows::default()
        },
    )])
}

fn plaintext(store: &Store, id: &str, value: &str) {
    store
        .lock()
        .execute(
            "INSERT INTO records VALUES('secrets',?1,?2)",
            params![id, json!({"id":id,"secret":value}).to_string()],
        )
        .unwrap();
}

fn raw(store: &Store, id: &str) -> String {
    store
        .lock()
        .query_row(
            "SELECT value FROM records WHERE kind='secrets' AND id=?1",
            [id],
            |row| row.get(0),
        )
        .unwrap()
}

fn secrets(store: &Store) -> Vec<Value> {
    store.load(&["secrets"]).unwrap()["secrets"]
        .iter()
        .map(|row| serde_json::from_str(row.get()).unwrap())
        .collect()
}

#[test]
fn sealed_credentials_survive_reopening() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("existing.sqlite");
    let store = Store::open(&path).unwrap();
    let large = "linked-state-".repeat(1200);
    let expected = vec![
        json!({"id":"account","secret":"example-session"}),
        json!({"id":"backup:app","secret":"example-password"}),
        json!({"id":"link:milestones:account","secret":large}),
    ];
    for row in &expected {
        store.write(put("secrets", row.clone())).unwrap();
    }
    assert_eq!(secrets(&store), expected);
    let sealed = raw(&store, "account");
    for id in ["account", "link:milestones:account", "backup:app"] {
        let text = raw(&store, id);
        assert!(taskies_crypto::parse(&serde_json::from_str(&text).unwrap()).is_ok());
        assert!(!text.contains("example-") && !text.contains("linked-state"));
    }
    drop(store);
    let store = Store::open(&path).unwrap();
    assert_eq!(secrets(&store), expected);
    assert_eq!(raw(&store, "account"), sealed);
    let snapshot = Store::read_only(&path).unwrap();
    assert!(snapshot.load(&["tasks"]).unwrap()["tasks"].is_empty());
}

#[test]
fn a_second_connection_cannot_replace_a_secret_created_on_first_use() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("backup.sqlite");
    let first = Store::open(&path).unwrap();
    let second = Store::open(&path).unwrap();
    assert!(secrets(&first).is_empty());
    assert!(secrets(&second).is_empty());

    let before = store_revision(&second.lock()).unwrap().unwrap_or(0);
    assert!(first.create_secret("backup:app", "first").unwrap());
    let inserted = store_revision(&second.lock()).unwrap().unwrap();
    assert!(inserted > before);
    assert_eq!(
        second
            .write_sync(Change::new(), None, Some(before), None)
            .unwrap(),
        None
    );
    assert!(!second.create_secret("backup:app", "second").unwrap());
    assert_eq!(store_revision(&second.lock()).unwrap(), Some(inserted));
    assert_eq!(
        secrets(&second),
        [json!({"id":"backup:app","secret":"first"})]
    );
    let sealed = raw(&second, "backup:app");
    assert!(taskies_crypto::parse(&serde_json::from_str(&sealed).unwrap()).is_ok());
}

#[test]
fn a_failed_key_readback_leaves_the_store_uninitialized() {
    let store = Store::memory().unwrap();
    let row = json!({"id":"a","secret":"first"});
    keyring::BAD_SAVE.set(true);
    let result = store.write(put("secrets", row.clone()));
    keyring::BAD_SAVE.set(false);
    assert!(matches!(result, Err(StoreError::Credentials)));
    assert!(marker(&store.lock()).unwrap().is_none());
    assert!(secrets(&store).is_empty());
    store.write(put("secrets", row.clone())).unwrap();
    assert_eq!(secrets(&store), [row]);
}

#[test]
fn locked_keys_keep_accounts_and_local_writes_without_clearing_outbox_or_secrets() {
    let store = Store::memory().unwrap();
    let initial = json!({"id":"account","secret":"old"});
    let mut change = put("accounts", json!({"id":"account","state":"old"}));
    change.extend(put("secrets", initial.clone()));
    change.extend(put("outbox", json!({"id":"queued"})));
    store.write(change).unwrap();
    let before = raw(&store, "account");
    keyring::LOCKED.set(true);
    let device = serde_json::to_value(store.device().unwrap()).unwrap();
    assert_eq!(device["credentialsLocked"], true);
    assert_eq!(device["accounts"][0]["state"], "old");
    assert_eq!(device["outbox"][0]["id"], "queued");
    assert!(device.get("secrets").is_none());
    let mut update = put("accounts", json!({"id":"account","state":"new"}));
    update.extend(put("secrets", json!({"id":"account","secret":"new"})));
    update.insert(
        "outbox".into(),
        Rows {
            delete: vec!["queued".into()],
            ..Rows::default()
        },
    );
    assert!(matches!(store.write(update), Err(StoreError::Credentials)));
    store
        .write(put("tasks", json!({"id":"work-offline"})))
        .unwrap();
    assert_eq!(raw(&store, "account"), before);
    keyring::LOCKED.set(false);
    let recovered = serde_json::to_value(store.device().unwrap()).unwrap();
    assert_eq!(recovered["credentialsLocked"], false);
    assert_eq!(recovered["secrets"][0], initial);
    assert_eq!(recovered["outbox"][0]["id"], "queued");
    assert_eq!(recovered["accounts"][0]["state"], "old");
    assert_eq!(store.load(&["tasks"]).unwrap()["tasks"].len(), 1);
}

#[test]
fn an_initialized_store_never_falls_back_to_plaintext_or_replaces_a_missing_key() {
    let store = Store::memory().unwrap();
    store
        .write(put("secrets", json!({"id":"a","secret":"first"})))
        .unwrap();
    let old = marker(&store.lock()).unwrap().unwrap();
    let sealed = raw(&store, "a");
    store
        .lock()
        .execute("INSERT INTO records VALUES('secrets','b',?1)", [&sealed])
        .unwrap();
    assert!(matches!(
        store.load(&["secrets"]),
        Err(StoreError::Credentials)
    ));
    store
        .lock()
        .execute("DELETE FROM records WHERE kind='secrets' AND id='b'", [])
        .unwrap();
    plaintext(&store, "b", "replacement");
    assert!(matches!(
        store.load(&["secrets"]),
        Err(StoreError::Credentials)
    ));
    keyring::remove(&format!("{PREFIX}{old}")).unwrap();
    assert!(matches!(
        store.write(put("secrets", json!({"id":"a","secret":"new"}))),
        Err(StoreError::Credentials)
    ));
    assert_eq!(marker(&store.lock()).unwrap(), Some(old));
    assert_eq!(raw(&store, "a"), sealed);
}

#[test]
fn transactions_roll_back_after_a_sealed_put_and_delete_only_the_selected_secret() {
    let store = Store::memory().unwrap();
    for (id, secret) in [("a", "first"), ("b", "second")] {
        store
            .write(put("secrets", json!({"id":id,"secret":secret})))
            .unwrap();
    }
    let original = secrets(&store);
    let mut update = put("secrets", json!({"id":"a","secret":"replacement"}));
    update.extend(put("tasks", json!({"missing":"id"})));
    assert!(store.write(update).is_err());
    assert_eq!(secrets(&store), original);
    store
        .write(Change::from([(
            "secrets".into(),
            Rows {
                delete: vec!["b".into()],
                ..Rows::default()
            },
        )]))
        .unwrap();
    assert_eq!(secrets(&store), original[..1]);
}

#[test]
fn unmarked_secrets_are_neither_opened_nor_overwritten() {
    let store = Store::memory().unwrap();
    keyring::LOCKED.set(true);
    assert!(!store.device().unwrap().credentials_locked);
    assert!(marker(&store.lock()).unwrap().is_none());
    keyring::LOCKED.set(false);
    plaintext(&store, "existing", "keep");
    let previous = raw(&store, "existing");
    assert!(store.device().unwrap().credentials_locked);
    assert!(matches!(
        store.write(put("secrets", json!({"id":"existing","secret":"replace"}))),
        Err(StoreError::Credentials)
    ));
    assert_eq!(raw(&store, "existing"), previous);
    assert!(marker(&store.lock()).unwrap().is_none());
}
