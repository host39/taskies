//! The SQLite store of the Tauri apps: the web app's `Store` port (`apps/web/src/store/types.ts`)
//! on a file in the app's data folder (`$XDG_DATA_HOME/app.taskies` on Linux).
//!
//! Except for desktop credentials, it stores the JSON the web app wrote, keyed by kind and id, and never reads its
//! fields: the task rules stay in the domain that the web app runs as WebAssembly. Until 1.0.0 a schema
//! change edits `SCHEMA` and raises `VERSION`: a file of another version is left as it is.

#[cfg(not(target_os = "android"))]
#[path = "credentials.rs"]
pub(crate) mod credentials;

use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

/// Record kinds (`KINDS` in the web app): synced, in backups and undo.
pub const KINDS: [&str; 9] = [
    "projects",
    "sections",
    "labels",
    "tasks",
    "filters",
    "views",
    "settings",
    "timeEntries",
    "attachments",
];

/// Device-only kinds (`DEVICE_KINDS` in the web app): never synced, never in backups.
pub const DEVICE_KINDS: [&str; 4] = ["accounts", "secrets", "outbox", "meta"];
const STORE_REVISION: &str = "device-store-revision";
const NEW_OUTBOX_VERSION: i64 = -1;

pub(crate) const CREDENTIAL_PREFIX: &str = "device-secrets:";
const CREDENTIAL_MARKER: &str = "SELECT value FROM records WHERE kind='device' AND id='secret-key'";

fn store_revision(connection: &Connection) -> rusqlite::Result<Option<i64>> {
    connection
        .query_row(
            "SELECT json_extract(value, '$.seq') FROM records WHERE kind = 'meta' AND id = ?1",
            [STORE_REVISION],
            |row| row.get(0),
        )
        .optional()
}

fn next_revision(connection: &Connection, stored: Option<i64>) -> rusqlite::Result<i64> {
    let latest = match stored {
        Some(revision) => revision,
        None => connection.query_row(
            "SELECT COALESCE(MAX(json_extract(value, '$.version')), 0) FROM records WHERE kind = 'outbox'",
            [],
            |row| row.get::<_, i64>(0),
        )?,
    };
    let clock = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|elapsed| i64::try_from(elapsed.as_millis()).ok())
        .unwrap_or(0);
    Ok(clock.max(latest + 1))
}

fn save_revision(connection: &Connection, revision: i64) -> rusqlite::Result<()> {
    let marker = serde_json::json!({ "id": STORE_REVISION, "seq": revision });
    connection.execute(
        "INSERT INTO records (kind, id, value) VALUES ('meta', ?1, ?2)
         ON CONFLICT (kind, id) DO UPDATE SET value = excluded.value",
        params![STORE_REVISION, marker.to_string()],
    )?;
    Ok(())
}

/// The schema version, kept in `PRAGMA user_version`; `0` is a new file.
const VERSION: u32 = 1;

const SCHEMA: &str = "CREATE TABLE records (
        kind  text NOT NULL,
        id    text NOT NULL,
        value text NOT NULL,
        PRIMARY KEY (kind, id)
    ) WITHOUT ROWID;
    CREATE TABLE blobs (
        id    text PRIMARY KEY,
        bytes blob NOT NULL
    ) WITHOUT ROWID;";

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("The device store could not finish this request. Try again.")]
    Interrupted,
    #[cfg_attr(
        not(target_os = "android"),
        error(
            "Unlock the secret store on this device and reopen Taskies. Your changes stay on this device until sync resumes."
        )
    )]
    #[cfg_attr(
        target_os = "android",
        error(
            "This Android version cannot open the saved credentials. Your local tasks and pending changes remain available."
        )
    )]
    Credentials,
    #[error("SQLite failed: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("A record changed in another tab. Copy any unsaved text, then reload before retrying.")]
    StaleRecordWrite,
    #[error("An attachment file was not ready to save. Try again.")]
    AttachmentStaging,
    #[error("Unknown record kind `{0}`.")]
    Kind(String),
    #[error("A record has no string `id`: {0}")]
    Record(#[from] serde_json::Error),
    #[error(
        "This app cannot open the store's schema ({0}); your data is unchanged. Open it with the matching Taskies version."
    )]
    Version(u32),
}

// Commands answer the web app with the message; the details went to the log.
impl Serialize for StoreError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

/// Rows of one kind to store (insert or replace) and ids to delete.
#[derive(Debug, Default, Deserialize)]
pub struct Rows {
    #[serde(default)]
    pub put: Vec<Box<RawValue>>,
    #[serde(default)]
    pub delete: Vec<String>,
}

/// One atomic write, by kind (`Change` and `DeviceChange` in the web app).
pub type Change = BTreeMap<String, Rows>;

#[derive(Debug, Deserialize)]
pub struct BlobBatch {
    pub id: String,
    pub attachments: Vec<String>,
}

/// Records by kind, as the JSON the web app stored.
pub type Records = BTreeMap<String, Vec<Box<RawValue>>>;

#[derive(Deserialize)]
struct Id<'a> {
    #[serde(borrow)]
    id: std::borrow::Cow<'a, str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRecords {
    #[serde(flatten)]
    rows: Records,
    credentials_locked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    credentials_message: Option<String>,
}

impl fmt::Debug for DeviceRecords {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("DeviceRecords")
            .field("credentials_locked", &self.credentials_locked)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ReadScope {
    #[default]
    Device,
    Queue,
    Sync,
    Workspace,
}

#[derive(Clone)]
pub struct Store {
    connection: Arc<Mutex<Connection>>,
}

impl fmt::Debug for Store {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("Store").finish_non_exhaustive()
    }
}

// Android keeps app-private rows until the keyring confirms durable writes. Check in
// the same transaction so a protected database can never receive a plaintext update.
#[cfg(target_os = "android")]
fn require_unsealed(db: &Connection) -> Result<(), StoreError> {
    if db.prepare_cached(CREDENTIAL_MARKER)?.exists([])? {
        return Err(StoreError::Credentials);
    }
    Ok(())
}

fn verify_records(transaction: &Connection, expected: &Change) -> Result<(), StoreError> {
    let mut read =
        transaction.prepare_cached("SELECT value FROM records WHERE kind = ?1 AND id = ?2")?;
    for (kind, rows) in expected {
        if !KINDS.contains(&kind.as_str()) {
            return Err(StoreError::Kind(kind.clone()));
        }
        for previous in &rows.put {
            let Id { id } = serde_json::from_str(previous.get())?;
            let saved: Option<String> = read
                .query_row(params![kind, id], |row| row.get(0))
                .optional()?;
            let Some(saved) = saved else {
                return Err(StoreError::StaleRecordWrite);
            };
            let saved: serde_json::Value = serde_json::from_str(&saved)?;
            if saved != serde_json::from_str::<serde_json::Value>(previous.get())? {
                return Err(StoreError::StaleRecordWrite);
            }
        }
        for id in &rows.delete {
            if read.exists(params![kind, id])? {
                return Err(StoreError::StaleRecordWrite);
            }
        }
    }
    Ok(())
}

impl Store {
    /// Opens (or creates) the store file. A file of another schema version is refused untouched.
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        Self::prepare(Connection::open(path)?)
    }

    /// Reads an existing workspace without creating it or updating its schema or settings.
    pub(crate) fn read_only(path: &Path) -> Result<Self, StoreError> {
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version != VERSION {
            return Err(StoreError::Version(version));
        }
        Ok(Self {
            connection: Arc::new(Mutex::new(connection)),
        })
    }

    /// A store that lives only in memory (tests).
    pub fn memory() -> Result<Self, StoreError> {
        Self::prepare(Connection::open_in_memory()?)
    }

    fn prepare(mut connection: Connection) -> Result<Self, StoreError> {
        let version: u32 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version != 0 && version != VERSION {
            return Err(StoreError::Version(version));
        }
        // WAL keeps reads going while a write commits; NORMAL sync is durable in WAL mode
        // except for the last commits on power loss, never corrupting the file.
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "synchronous", "NORMAL")?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        if version == 0 {
            let transaction = connection.transaction()?;
            transaction.execute_batch(SCHEMA)?;
            transaction.pragma_update(None, "user_version", VERSION)?;
            transaction.commit()?;
        }
        connection.execute_batch(
            "CREATE TEMP TABLE attachment_staging (
               batch text NOT NULL,
               attachment text NOT NULL,
               bytes blob NOT NULL,
               PRIMARY KEY (batch, attachment)
             ) WITHOUT ROWID",
        )?;
        Ok(Self {
            connection: Arc::new(Mutex::new(connection)),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        // A panic while holding the lock cannot leave a half-written transaction behind:
        // SQLite rolls back an open transaction when it is dropped.
        self.connection
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Keep the workspace, outbox and account boundaries usable while the OS store is locked.
    pub fn device(&self) -> Result<DeviceRecords, StoreError> {
        self.device_snapshot(ReadScope::Device)
    }

    pub fn device_snapshot(&self, scope: ReadScope) -> Result<DeviceRecords, StoreError> {
        let include_revision = scope != ReadScope::Device;
        let mut kinds = match scope {
            ReadScope::Device | ReadScope::Sync => DEVICE_KINDS.to_vec(),
            ReadScope::Queue => vec!["outbox", "meta"],
            ReadScope::Workspace => [DEVICE_KINDS.as_slice(), KINDS.as_slice()].concat(),
        };
        match self.load_rows(&kinds, include_revision) {
            Ok(rows) => Ok(DeviceRecords {
                rows,
                credentials_locked: false,
                credentials_message: None,
            }),
            Err(error @ StoreError::Credentials) => {
                kinds.retain(|kind| *kind != "secrets");
                Ok(DeviceRecords {
                    rows: self.load_rows(&kinds, include_revision)?,
                    credentials_locked: true,
                    credentials_message: Some(error.to_string()),
                })
            }
            Err(error) => Err(error),
        }
    }

    /// Every record of the given kinds, each kind present even when empty.
    pub fn load(&self, kinds: &[&str]) -> Result<Records, StoreError> {
        self.load_rows(kinds, false)
    }

    fn load_rows(&self, kinds: &[&str], include_revision: bool) -> Result<Records, StoreError> {
        let secrets = kinds.contains(&"secrets");
        #[cfg(not(target_os = "android"))]
        let keys = if secrets {
            self.credentials(false)?
        } else {
            None
        };
        let mut connection = self.lock();
        let tx = connection.transaction()?;
        #[cfg(target_os = "android")]
        if secrets {
            require_unsealed(&tx)?;
        }
        let mut statement = tx.prepare_cached(
            "SELECT id, value FROM records
             WHERE kind = ?1 AND (?2 OR kind <> 'meta' OR id <> ?3) ORDER BY id",
        )?;
        let mut records = Records::new();
        for kind in kinds {
            let rows = statement
                .query_map(params![kind, include_revision, STORE_REVISION], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .map(|pair| {
                    let row = pair?;
                    #[cfg(not(target_os = "android"))]
                    if *kind == "secrets" {
                        return credentials::open(keys.as_ref(), &row.0, &row.1);
                    }
                    Ok(RawValue::from_string(row.1)?)
                })
                .collect::<Result<Vec<_>, StoreError>>()?;
            records.insert((*kind).to_owned(), rows);
        }
        Ok(records)
    }

    /// Applies every part in one transaction: either all of it is stored, or none.
    pub fn write(&self, change: Change) -> Result<(), StoreError> {
        self.write_sync(change, None, None, None).map(|_| ())
    }

    pub fn create_secret(&self, id: &str, secret: &str) -> Result<bool, StoreError> {
        let value = serde_json::json!({ "id": id, "secret": secret }).to_string();
        #[cfg(not(target_os = "android"))]
        let value = credentials::seal(
            &self.credentials(true)?.ok_or(StoreError::Credentials)?,
            id,
            &value,
        )?;
        let mut connection = self.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        #[cfg(target_os = "android")]
        require_unsealed(&transaction)?;
        let created = transaction.execute(
            "INSERT INTO records (kind, id, value) VALUES ('secrets', ?1, ?2)
             ON CONFLICT (kind, id) DO NOTHING",
            params![id, value],
        )?;
        if created == 1 {
            let revision = next_revision(&transaction, store_revision(&transaction)?)?;
            save_revision(&transaction, revision)?;
        }
        transaction.commit()?;
        Ok(created == 1)
    }

    pub fn write_sync(
        &self,
        change: Change,
        expected: Option<&Change>,
        expected_revision: Option<i64>,
        blobs: Option<&BlobBatch>,
    ) -> Result<Option<i64>, StoreError> {
        let secrets = change
            .get("secrets")
            .is_some_and(|rows| !rows.put.is_empty() || !rows.delete.is_empty());
        #[cfg(not(target_os = "android"))]
        let keys = if secrets {
            self.credentials(true)?
        } else {
            None
        };
        let mut connection = self.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored = store_revision(&transaction)?;
        if expected_revision.is_some_and(|expected| expected != stored.unwrap_or(0)) {
            return Ok(None);
        }
        let revision = next_revision(&transaction, stored)?;
        if let Some(expected) = expected {
            verify_records(&transaction, expected)?;
        }
        if let Some(batch) = blobs {
            promote_blobs(&transaction, &change, batch)?;
        }
        #[cfg(target_os = "android")]
        if secrets {
            require_unsealed(&transaction)?;
        }
        {
            let mut put = transaction.prepare_cached(
                "INSERT INTO records (kind, id, value) VALUES (?1, ?2, ?3)
                 ON CONFLICT (kind, id) DO UPDATE SET value = excluded.value",
            )?;
            let mut delete =
                transaction.prepare_cached("DELETE FROM records WHERE kind = ?1 AND id = ?2")?;
            for (kind, rows) in &change {
                if !KINDS.contains(&kind.as_str()) && !DEVICE_KINDS.contains(&kind.as_str()) {
                    return Err(StoreError::Kind(kind.clone()));
                }
                for id in &rows.delete {
                    delete.execute(params![kind, id])?;
                }
                for row in &rows.put {
                    let Id { id } = serde_json::from_str(row.get()).map_err(|error| {
                        if kind == "secrets" {
                            StoreError::Credentials
                        } else {
                            StoreError::Record(error)
                        }
                    })?;
                    #[cfg(not(target_os = "android"))]
                    if kind == "secrets" {
                        let sealed = credentials::seal(
                            keys.as_ref().ok_or(StoreError::Credentials)?,
                            &id,
                            row.get(),
                        )?;
                        put.execute(params![kind, id, sealed])?;
                        continue;
                    }
                    if kind == "outbox" {
                        let mut entry: serde_json::Value = serde_json::from_str(row.get())?;
                        if entry.get("version").and_then(serde_json::Value::as_i64)
                            == Some(NEW_OUTBOX_VERSION)
                        {
                            entry["version"] = revision.into();
                            put.execute(params![kind, id, entry.to_string()])?;
                            continue;
                        }
                    }
                    put.execute(params![kind, id, row.get()])?;
                }
            }
        }
        save_revision(&transaction, revision)?;
        transaction.commit()?;
        Ok(Some(revision))
    }

    pub fn stage_blob(&self, batch: &str, id: &str, bytes: &[u8]) -> Result<(), StoreError> {
        self.lock().execute(
            "INSERT INTO attachment_staging (batch, attachment, bytes) VALUES (?1, ?2, ?3)",
            params![batch, id, bytes],
        )?;
        Ok(())
    }

    pub fn discard_blob_batch(&self, batch: &str) -> Result<(), StoreError> {
        self.lock()
            .execute("DELETE FROM attachment_staging WHERE batch = ?1", [batch])?;
        Ok(())
    }

    pub fn blob(&self, id: &str) -> Result<Option<Vec<u8>>, StoreError> {
        let connection = self.lock();
        Ok(connection
            .query_row("SELECT bytes FROM blobs WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .optional()?)
    }

    pub fn put_blob(&self, id: &str, bytes: &[u8]) -> Result<(), StoreError> {
        self.lock().execute(
            "INSERT INTO blobs (id, bytes) VALUES (?1, ?2)
             ON CONFLICT (id) DO UPDATE SET bytes = excluded.bytes",
            params![id, bytes],
        )?;
        Ok(())
    }

    pub fn cache_blob(&self, id: &str, bytes: &[u8], checksum: &str) -> Result<bool, StoreError> {
        let written = self.lock().execute(
            "INSERT INTO blobs (id, bytes)
             SELECT ?1, ?2 WHERE EXISTS (
               SELECT 1 FROM records
               WHERE kind = 'attachments' AND id = ?1 AND json_extract(value, '$.sha256') = ?3
             )
             ON CONFLICT (id) DO UPDATE SET bytes = excluded.bytes",
            params![id, bytes, checksum],
        )?;
        Ok(written == 1)
    }

    pub fn delete_blobs(&self, ids: &[String]) -> Result<(), StoreError> {
        let mut connection = self.lock();
        let transaction = connection.transaction()?;
        {
            let mut delete = transaction.prepare_cached("DELETE FROM blobs WHERE id = ?1")?;
            for id in ids {
                delete.execute([id])?;
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn blob_ids(&self) -> Result<Vec<String>, StoreError> {
        let connection = self.lock();
        let mut statement = connection.prepare_cached("SELECT id FROM blobs ORDER BY id")?;
        let ids = statement
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<String>, _>>()?;
        Ok(ids)
    }
}

fn promote_blobs(
    transaction: &rusqlite::Transaction<'_>,
    change: &Change,
    batch: &BlobBatch,
) -> Result<(), StoreError> {
    let attachment_rows = change
        .get("attachments")
        .ok_or(StoreError::AttachmentStaging)?;
    let records = attachment_rows
        .put
        .iter()
        .map(|row| serde_json::from_str::<Id<'_>>(row.get()).map(|id| id.id))
        .collect::<Result<HashSet<_>, _>>()?;
    let mut promote = transaction.prepare_cached(
        "INSERT INTO blobs (id, bytes)
         SELECT attachment, bytes FROM attachment_staging WHERE batch = ?1 AND attachment = ?2
         ON CONFLICT (id) DO UPDATE SET bytes = excluded.bytes",
    )?;
    for id in &batch.attachments {
        if !records.contains(id.as_str()) || promote.execute(params![batch.id, id])? != 1 {
            return Err(StoreError::AttachmentStaging);
        }
    }
    transaction.execute(
        "DELETE FROM attachment_staging WHERE batch = ?1",
        [&batch.id],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(json: &str) -> Box<RawValue> {
        RawValue::from_string(json.to_owned()).expect("valid JSON")
    }

    fn put(kind: &str, rows: &[&str]) -> Change {
        let mut change = Change::new();
        change.insert(
            kind.to_owned(),
            Rows {
                put: rows.iter().map(|row| raw(row)).collect(),
                delete: vec![],
            },
        );
        change
    }

    fn texts(records: &Records, kind: &str) -> Vec<String> {
        records[kind]
            .iter()
            .map(|row| row.get().to_owned())
            .collect()
    }

    #[test]
    fn stores_replaces_and_deletes_records() {
        let store = Store::memory().expect("store");
        store
            .write(put(
                "tasks",
                &[r#"{"id":"a","title":"One"}"#, r#"{"id":"b"}"#],
            ))
            .expect("write");
        store
            .write(put("tasks", &[r#"{"id":"a","title":"Two"}"#]))
            .expect("replace");
        let mut change = Change::new();
        change.insert(
            "tasks".to_owned(),
            Rows {
                put: vec![],
                delete: vec!["b".to_owned()],
            },
        );
        store.write(change).expect("delete");

        let records = store.load(&["tasks", "projects"]).expect("load");
        assert_eq!(texts(&records, "tasks"), [r#"{"id":"a","title":"Two"}"#]);
        assert!(records["projects"].is_empty());
    }

    #[test]
    fn keeps_kinds_apart() {
        let store = Store::memory().expect("store");
        let mut change = put("tasks", &[r#"{"id":"x"}"#]);
        change.extend(put("outbox", &[r#"{"id":"x","version":1}"#]));
        store.write(change).expect("write");

        let records = store.load(&KINDS).expect("load");
        assert_eq!(texts(&records, "tasks"), [r#"{"id":"x"}"#]);
        let device = store.load(&DEVICE_KINDS).expect("load device");
        assert_eq!(texts(&device, "outbox"), [r#"{"id":"x","version":1}"#]);
    }

    #[test]
    fn a_failed_part_rolls_back_the_whole_write() {
        let store = Store::memory().expect("store");
        let mut change = put("projects", &[r#"{"id":"p"}"#]);
        change.extend(put("tasks", &[r#"{"title":"no id"}"#]));
        assert!(matches!(store.write(change), Err(StoreError::Record(_))));

        let mut change = put("projects", &[r#"{"id":"p"}"#]);
        change.extend(put("unknown", &[r#"{"id":"u"}"#]));
        assert!(matches!(store.write(change), Err(StoreError::Kind(_))));

        let records = store.load(&["projects"]).expect("load");
        assert!(records["projects"].is_empty());
    }

    #[test]
    fn stores_blobs() {
        let store = Store::memory().expect("store");
        store.put_blob("a", b"hello").expect("put");
        store.put_blob("b", &[0, 255]).expect("put");
        store.put_blob("a", b"again").expect("replace");

        assert_eq!(store.blob("a").expect("get"), Some(b"again".to_vec()));
        assert_eq!(store.blob("missing").expect("get"), None);
        assert_eq!(store.blob_ids().expect("ids"), ["a", "b"]);
        store.delete_blobs(&["a".to_owned()]).expect("delete");
        assert_eq!(store.blob_ids().expect("ids"), ["b"]);
    }

    #[test]
    fn reopens_a_file_and_refuses_another_schema() {
        let folder = std::env::temp_dir().join(format!("taskies-store-{}", std::process::id()));
        std::fs::create_dir_all(&folder).expect("folder");
        let path = folder.join("taskies.sqlite3");
        Store::open(&path)
            .expect("open")
            .write(put("labels", &[r#"{"id":"l"}"#]))
            .expect("write");

        let store = Store::open(&path).expect("reopen");
        assert_eq!(
            texts(&store.load(&["labels"]).expect("load"), "labels"),
            [r#"{"id":"l"}"#]
        );
        drop(store);

        let connection = Connection::open(&path).expect("connection");
        connection
            .pragma_update(None, "user_version", 99)
            .expect("bump");
        drop(connection);
        assert!(matches!(Store::open(&path), Err(StoreError::Version(99))));
        std::fs::remove_dir_all(&folder).expect("cleanup");
    }
}
