use super::*;

const DEVICE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn scratch(tag: &str) -> std::path::PathBuf {
    let folder = std::env::temp_dir().join(format!("taskies-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&folder);
    fs::create_dir_all(&folder).expect("folder");
    folder
}

fn state(schedule: &str, next_at: i64, encrypt: bool) -> State {
    State {
        device_id: Some(DEVICE.to_owned()),
        settings: Settings {
            schedule: schedule.to_owned(),
            keep: 2,
            attachments: true,
            encrypt,
            other: Map::from_iter([("minute".to_owned(), Value::from(720))]),
        },
        status: Status {
            next_at: Some(next_at),
            ..Status::default()
        },
    }
}

fn put(store: &Store, kind: &str, row: Value) {
    let change =
        serde_json::from_value(serde_json::json!({ kind: { "put": [row] } })).expect("change");
    store.write(change).expect("write");
}

#[test]
fn advances_past_now_once() {
    assert_eq!(advance("daily", 1000, 1000), Some(1000 + DAY));
    assert_eq!(
        advance("daily", 1000, 1000 + 3 * DAY + 5),
        Some(1000 + 4 * DAY)
    );
    assert_eq!(advance("weekly", 0, 1), Some(7 * DAY));
    assert_eq!(advance("off", 0, 1), None);
}

#[test]
fn writes_a_due_backup_and_plans_the_next() {
    let data = scratch("backup-run");
    let store = Store::memory().expect("store");
    assert_eq!(due(&data, &store, "test", 10), Outcome::NotDue);

    save(&data, &state("daily", 100, false)).expect("save");
    assert_eq!(due(&data, &store, "test", 50), Outcome::NotDue);
    let Outcome::Written(name) = due(&data, &store, "test", 200) else {
        panic!("written expected");
    };
    assert_eq!(name, files::name(200, false, DEVICE));
    let saved = load(&data).expect("state");
    assert_eq!(saved.status.last_at, Some(200));
    assert_eq!(saved.status.next_at, Some(100 + DAY));
    assert_eq!(saved.settings.other["minute"], Value::from(720));
    let folder = files::open(&data).expect("folder");
    let bytes = files::read(&folder, &name).expect("read");
    assert!(taskies_backup::open(&bytes, None).is_ok());
    fs::remove_dir_all(&data).expect("cleanup");
}

#[test]
fn encrypts_with_the_device_password_or_says_it_is_missing() {
    let data = scratch("backup-run-age");
    let store = Store::memory().expect("store");
    save(&data, &state("weekly", 0, true)).expect("save");
    let Outcome::Failed(error) = due(&data, &store, "test", 1) else {
        panic!("failure expected");
    };
    assert!(error.contains("password is missing"));
    assert_eq!(load(&data).expect("state").status.failed_at, Some(1));

    put(
        &store,
        "secrets",
        serde_json::json!({ "id": SECRET, "secret": "correct horse" }),
    );
    save(&data, &state("weekly", 0, true)).expect("save");
    let Outcome::Written(name) = due(&data, &store, "test", 2) else {
        panic!("written expected");
    };
    assert!(name.ends_with(".zip.age"));
    fs::remove_dir_all(&data).expect("cleanup");
}

#[test]
fn empty_scheduled_backup_preserves_the_device_archive() {
    let data = scratch("backup-empty-rotation");
    let store = Store::memory().expect("store");
    let folder = files::open(&data).expect("folder");
    let existing = files::name(5, false, DEVICE);
    files::write(&folder, &existing, b"existing backup").expect("write fixture");
    save(&data, &state("daily", 100, false)).expect("save");
    let Outcome::Failed(error) = due(&data, &store, "test", 200) else {
        panic!("failure expected");
    };
    assert!(error.contains("no workspace data"));
    assert_eq!(files::list(&folder).expect("retained").len(), 1);
    assert_eq!(files::read(&folder, &existing).unwrap(), b"existing backup");
    fs::remove_dir_all(&data).expect("cleanup");
}
