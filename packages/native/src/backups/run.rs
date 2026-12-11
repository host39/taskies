//! Scheduled app backups outside the web view (`docs/backup.md`, "App Backups"): Android's
//! background worker (`BackupWorker.kt`) calls [`due`] while the app is closed. It reads the
//! schedule the web app keeps in `app-backups.json` (through the `backup_schedule_*`
//! commands), writes the backup with the same format code as the web app (`taskies-backup`),
//! prunes past the retention count, and records the outcome there for the settings page.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use taskies_backup::{Attachment, Data, ExportOptions, export};
use tauri::{AppHandle, Runtime};

use crate::backups::commands::data;
use crate::backups::files;
use crate::store::{KINDS, Store};

/// The schedule and its last outcome, next to the store.
const FILE: &str = "app-backups.json";
/// The id of the backup password in the device's secret store (`SECRET` in the web app).
const SECRET: &str = "backup:app";

const DAY: i64 = 24 * 60 * 60 * 1000;

/// `AppBackupState` of the web app. Unknown fields are kept as they are.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct State {
    pub settings: Settings,
    #[serde(default)]
    pub status: Status,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// `off`, `daily`, or `weekly`.
    pub schedule: String,
    pub keep: usize,
    pub attachments: bool,
    pub encrypt: bool,
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_at: Option<i64>,
}

/// What a background run did.
#[derive(Debug, Eq, PartialEq)]
pub enum Outcome {
    /// Off, or not yet time.
    NotDue,
    /// The file name of the new backup.
    Written(String),
    /// Why it failed; also kept for the settings page.
    Failed(String),
}

pub fn load(data: &Path) -> Option<State> {
    let text = fs::read_to_string(data.join(FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn save(data: &Path, state: &State) -> Result<(), String> {
    let text = serde_json::to_string(state).map_err(|error| error.to_string())?;
    let partial = data.join(format!("{FILE}.partial"));
    fs::write(&partial, text).map_err(|error| error.to_string())?;
    fs::rename(&partial, data.join(FILE)).map_err(|error| error.to_string())
}

/// The slot after `now`, one day or week at a time from the missed one. A missed slot runs
/// once, not once per slot. Daylight saving moves it by an hour until the web app plans the
/// next slot in local time again.
fn advance(schedule: &str, next_at: i64, now: i64) -> Option<i64> {
    let step = match schedule {
        "daily" => DAY,
        "weekly" => 7 * DAY,
        _ => return None,
    };
    let missed = (now - next_at).div_euclid(step) + 1;
    Some(next_at + missed.max(1) * step)
}

/// Runs the scheduled backup when it is due, in the data folder `data` with the store `store`.
pub fn due(data: &Path, store: &Store, app: &str, now: i64) -> Outcome {
    let Some(mut state) = load(data) else {
        return Outcome::NotDue;
    };
    let Some(next_at) = state.status.next_at else {
        return Outcome::NotDue;
    };
    if state.settings.schedule == "off" || next_at > now {
        return Outcome::NotDue;
    }
    let result = write(data, store, &state.settings, app, now);
    state.status.next_at = advance(&state.settings.schedule, next_at, now);
    let outcome = match result {
        Ok(name) => {
            state.status.last_at = Some(now);
            state.status.failed_at = None;
            state.status.error = None;
            Outcome::Written(name)
        }
        Err(error) => {
            tracing::warn!(error = %error, "native.backups.scheduled-failed");
            state.status.failed_at = Some(now);
            state.status.error = Some(error.clone());
            Outcome::Failed(error)
        }
    };
    if let Err(error) = save(data, &state) {
        tracing::warn!(error = %error, "native.backups.schedule-save.failed");
    }
    outcome
}

fn write(
    data: &Path,
    store: &Store,
    settings: &Settings,
    app: &str,
    now: i64,
) -> Result<String, String> {
    let records = store.load(&KINDS).map_err(|error| error.to_string())?;
    let mut collections = Map::new();
    for (kind, rows) in &records {
        let rows: Vec<Value> = rows
            .iter()
            .map(|row| serde_json::from_str(row.get()))
            .collect::<Result<_, _>>()
            .map_err(|error| error.to_string())?;
        collections.insert(kind.clone(), Value::Array(rows));
    }
    let snapshot: Data =
        serde_json::from_value(Value::Object(collections)).map_err(|error| error.to_string())?;
    let attachments = if settings.attachments {
        files_of(store, &snapshot)?
    } else {
        Vec::new()
    };
    let password =
        if settings.encrypt {
            Some(password(store)?.ok_or(
                "The backup password is missing on this device. Turn encryption off and on.",
            )?)
        } else {
            None
        };
    let mut options = ExportOptions::new(app, now);
    options.attachments = settings.attachments;
    options.password = password;
    let encrypted = options.password.is_some();
    let bytes = export(&snapshot, &attachments, &options).map_err(|error| error.to_string())?;
    let folder = files::open(data)?;
    let name = files::name(now, encrypted);
    files::write(&folder, &name, &bytes)?;
    files::prune(&folder, settings.keep)?;
    Ok(name)
}

/// The files of the attachment records this device holds; the rest are left out.
fn files_of(store: &Store, snapshot: &Data) -> Result<Vec<Attachment>, String> {
    let mut found = Vec::new();
    for row in &snapshot.attachments {
        if let Some(bytes) = store.blob(&row.id).map_err(|error| error.to_string())? {
            found.push(Attachment {
                id: row.id.clone(),
                name: row.name.clone(),
                mime_type: row.mime_type.clone(),
                bytes,
            });
        }
    }
    Ok(found)
}

fn password(store: &Store) -> Result<Option<String>, String> {
    let device = store
        .load(&["secrets"])
        .map_err(|error| error.to_string())?;
    for row in device.get("secrets").into_iter().flatten() {
        let secret: Value = serde_json::from_str(row.get()).map_err(|error| error.to_string())?;
        if secret.get("id").and_then(Value::as_str) == Some(SECRET) {
            return Ok(secret
                .get("secret")
                .and_then(Value::as_str)
                .map(str::to_owned));
        }
    }
    Ok(None)
}

/// The schedule as the background run last left it, for the web app to take its outcome.
#[tauri::command]
pub fn backup_schedule_get<R: Runtime>(app: AppHandle<R>) -> Result<Option<State>, String> {
    Ok(load(&data(&app)?))
}

/// The web app's settings and status, for the background run.
#[tauri::command]
pub fn backup_schedule_save<R: Runtime>(app: AppHandle<R>, state: State) -> Result<(), String> {
    save(&data(&app)?, &state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> std::path::PathBuf {
        let folder = std::env::temp_dir().join(format!("taskies-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).expect("folder");
        folder
    }

    fn state(schedule: &str, next_at: i64, encrypt: bool) -> State {
        State {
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
        assert_eq!(name, files::name(200, false));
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
}
