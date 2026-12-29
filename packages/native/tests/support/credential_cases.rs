use crate::store::credentials::{PREFIX, keyring, marker};
use crate::store::{Change, Rows, Store, StoreError};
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

fn legacy(store: &Store, id: &str, value: &str) {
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
fn existing_credentials_migrate_once_and_survive_reopening() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("existing.sqlite");
    let store = Store::open(&path).unwrap();
    let large = "linked-state-".repeat(1200);
    legacy(&store, "account", "example-session");
    legacy(&store, "link:milestones:account", &large);
    legacy(&store, "backup:app", "example-password");
    let expected = vec![
        json!({"id":"account","secret":"example-session"}),
        json!({"id":"backup:app","secret":"example-password"}),
        json!({"id":"link:milestones:account","secret":large}),
    ];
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
fn a_failed_key_readback_or_interrupted_migration_preserves_every_original() {
    let store = Store::memory().unwrap();
    legacy(&store, "a", "first");
    legacy(&store, "b", "second");
    let originals = [raw(&store, "a"), raw(&store, "b")];
    keyring::BAD_SAVE.set(true);
    assert!(matches!(
        store.load(&["secrets"]),
        Err(StoreError::Credentials)
    ));
    keyring::BAD_SAVE.set(false);
    assert!(marker(&store.lock()).unwrap().is_none());
    store.lock().execute_batch("CREATE TRIGGER interrupt BEFORE UPDATE ON records WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT,'interrupted'); END").unwrap();
    assert!(store.load(&["secrets"]).is_err());
    assert_eq!([raw(&store, "a"), raw(&store, "b")], originals);
    assert!(marker(&store.lock()).unwrap().is_none());
    store
        .lock()
        .execute_batch("DROP TRIGGER interrupt")
        .unwrap();
    assert_eq!(secrets(&store).len(), 2);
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
    legacy(&store, "b", "replacement");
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
    legacy(&store, "a", "first");
    legacy(&store, "b", "second");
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
fn unavailable_keyring_does_not_open_or_overwrite_legacy_tokens() {
    let store = Store::memory().unwrap();
    keyring::LOCKED.set(true);
    assert!(!store.device().unwrap().credentials_locked);
    assert!(marker(&store.lock()).unwrap().is_none());
    legacy(&store, "existing", "keep");
    let previous = raw(&store, "existing");
    assert!(store.device().unwrap().credentials_locked);
    assert!(matches!(
        store.write(put("secrets", json!({"id":"existing","secret":"replace"}))),
        Err(StoreError::Credentials)
    ));
    assert_eq!(raw(&store, "existing"), previous);
    keyring::LOCKED.set(false);
    assert_eq!(
        secrets(&store),
        vec![json!({"id":"existing","secret":"keep"})]
    );
    assert_ne!(raw(&store, "existing"), previous);
}
