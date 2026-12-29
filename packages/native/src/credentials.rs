//! Per-installation protection for the device's secrets, separate from account encryption.
//! The OS holds only a small RSAuth key. Keeping the sealed rows in SQLite lets account,
//! cursor, outbox, link and credential edits continue to commit or roll back together.
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use taskies_crypto::{Keys, OsRandom};

#[cfg(not(test))]
use crate::keys as keyring;
#[cfg(test)]
#[path = "../tests/support/credential_keys.rs"]
mod keyring;

use crate::store::{Store, StoreError};

pub(crate) const PREFIX: &str = "device-secrets:";
const KIND: &str = "secrets";
const MARKER: &str = "SELECT value FROM records WHERE kind='device' AND id='secret-key'";

fn marker(db: &Connection) -> Result<Option<String>, StoreError> {
    Ok(db.query_row(MARKER, [], |row| row.get(0)).optional()?)
}

fn load(kid: &str) -> Result<Keys, StoreError> {
    let entry = format!("{PREFIX}{kid}");
    let text = keyring::load(&entry)
        .map_err(|_| StoreError::Credentials)?
        .ok_or(StoreError::Credentials)?;
    let keys = Keys::import(&text).map_err(|_| StoreError::Credentials)?;
    if keys.kid().to_string() != kid {
        return Err(StoreError::Credentials);
    }
    Ok(keys)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Secret {
    id: String,
    secret: String,
}

fn validated(value: &str, id: &str) -> Result<Value, StoreError> {
    let row: Secret = serde_json::from_str(value).map_err(|_| StoreError::Credentials)?;
    if row.id != id {
        return Err(StoreError::Credentials);
    }
    Ok(serde_json::json!({"id":row.id,"secret":row.secret}))
}

pub(super) fn seal(keys: &Keys, id: &str, value: &str) -> Result<String, StoreError> {
    let data = validated(value, id)?;
    let envelope = taskies_crypto::seal(keys, &mut OsRandom, KIND, id, &data)
        .map_err(|_| StoreError::Credentials)?;
    serde_json::to_string(&envelope).map_err(|_| StoreError::Credentials)
}

pub(super) fn open(
    keys: Option<&Keys>,
    id: &str,
    sealed: &str,
) -> Result<Box<RawValue>, StoreError> {
    let keys = keys.ok_or(StoreError::Credentials)?;
    let data = serde_json::from_str(sealed).map_err(|_| StoreError::Credentials)?;
    let envelope = taskies_crypto::parse(&data).map_err(|_| StoreError::Credentials)?;
    let row =
        taskies_crypto::open(keys, KIND, id, &envelope).map_err(|_| StoreError::Credentials)?;
    let json = serde_json::to_string(&row).map_err(|_| StoreError::Credentials)?;
    validated(&json, id)?;
    Ok(RawValue::from_string(json)?)
}

impl Store {
    /// Keychain calls can block on user interaction. Never hold a SQLite lock across one.
    pub(super) fn credentials(&self, write: bool) -> Result<Option<Keys>, StoreError> {
        {
            let db = self.lock();
            if let Some(kid) = marker(&db)? {
                drop(db);
                return load(&kid).map(Some);
            }
            if !write
                && !db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM records WHERE kind='secrets')",
                    [],
                    |row| row.get::<_, bool>(0),
                )?
            {
                return Ok(None);
            }
        }
        let generated = Keys::generate(&mut OsRandom);
        let kid = generated.kid().to_string();
        let entry = format!("{PREFIX}{kid}");
        keyring::save(&entry, &generated.export()).map_err(|_| StoreError::Credentials)?;
        let result = load(&kid).and_then(|keys| {
            if keys.export() != generated.export() {
                return Err(StoreError::Credentials);
            }
            self.initialize_keys(&keys)
        });
        // Another process may have initialized this workspace while we were in the keychain.
        // Never retire a key the database could still reference, even on a failed commit.
        if matches!(&result, Ok(None)) {
            return Ok(Some(generated));
        }
        if marker(&self.lock()).is_ok_and(|stored| stored.as_deref() != Some(&kid)) {
            let _ = keyring::remove(&entry);
        }
        let winner = result.map_err(|_| StoreError::Credentials)?;
        winner.map(|kid| load(&kid)).transpose()
    }

    fn initialize_keys(&self, keys: &Keys) -> Result<Option<String>, StoreError> {
        let mut db = self.lock();
        db.pragma_update(None, "secure_delete", "ON")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(existing) = marker(&tx)? {
            return Ok(Some(existing));
        }
        let legacy = tx
            .prepare("SELECT id,value FROM records WHERE kind='secrets'")?
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for (id, value) in &legacy {
            let sealed = seal(keys, id, value)?;
            tx.execute(
                "UPDATE records SET value=?1 WHERE kind='secrets' AND id=?2",
                params![sealed, id],
            )?;
        }
        tx.execute(
            "INSERT INTO records(kind,id,value) VALUES ('device','secret-key',?1)",
            [keys.kid().to_string()],
        )?;
        tx.commit()?;
        if !legacy.is_empty() {
            // A concurrent reader may still need an older WAL snapshot.
            let _ = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                row.get::<_, i64>(0)
            });
        }
        Ok(None)
    }
}

#[cfg(test)]
#[path = "../tests/support/credential_cases.rs"]
mod tests;
