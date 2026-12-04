//! WebAssembly bindings to `taskies-backup` (`docs/backup.md`).
//!
//! A module of its own: ZIP, SHA-256 and age encryption roughly double the size of the domain
//! module, and only the backup screen needs them, so the web app loads this one on demand.
//! The typed wrapper is `ts/backup.ts` (`@taskies/wasm/backup`).

use serde::Serialize;
use serde::de::DeserializeOwned;
use taskies_backup::{BackupError, Data, ExportOptions, ImportOptions, Manifest};
use wasm_bindgen::prelude::{JsError, JsValue, wasm_bindgen};

fn read<T: DeserializeOwned>(value: JsValue) -> Result<T, JsError> {
    serde_wasm_bindgen::from_value(value).map_err(|error| JsError::new(&error.to_string()))
}

fn write<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    value
        .serialize(&serializer)
        .map_err(|error| JsError::new(&error.to_string()))
}

fn reject(error: BackupError) -> JsError {
    JsError::new(&error.to_string())
}

/// Writes a backup archive (a ZIP, or an age file when `options.password` is set) of `data`.
#[wasm_bindgen(js_name = exportBackup)]
pub fn export_backup(data: JsValue, options: JsValue) -> Result<Vec<u8>, JsError> {
    let data: Data = read(data)?;
    let options: ExportOptions = read(options)?;
    taskies_backup::export(&data, &[], &options).map_err(reject)
}

/// `taskies-backup-YYYY-MM-DD.zip`, or `.zip.age` when encrypted. `today` is the local date.
#[wasm_bindgen(js_name = backupFileName)]
pub fn backup_file_name(today: &str, encrypted: bool) -> Result<String, JsError> {
    let date: jiff::civil::Date = today
        .parse()
        .map_err(|_| JsError::new(&format!("date: {today} is not a YYYY-MM-DD date")))?;
    Ok(taskies_backup::file_name(date, encrypted))
}

/// True when the file is an encrypted backup, which needs a password to open.
#[wasm_bindgen(js_name = isEncryptedBackup)]
pub fn is_encrypted_backup(bytes: &[u8]) -> bool {
    taskies_backup::is_encrypted(bytes)
}

/// An opened and checked backup, without attachment bytes (the web app has no attachments yet).
#[derive(Serialize)]
struct Opened {
    manifest: Manifest,
    data: Data,
}

/// Opens and checks a backup, decrypting it with `password` when it is encrypted. Throws a
/// message for the user when the password is wrong or missing, or the file is damaged.
#[wasm_bindgen(js_name = openBackup)]
pub fn open_backup(bytes: &[u8], password: Option<String>) -> Result<JsValue, JsError> {
    let backup = taskies_backup::open(bytes, password.as_deref()).map_err(reject)?;
    write(&Opened {
        manifest: backup.manifest,
        data: backup.data,
    })
}

/// Plans importing `backup` into `current` as one change with a report. Changes nothing.
#[wasm_bindgen(js_name = planImport)]
pub fn plan_import(
    backup: JsValue,
    current: JsValue,
    options: JsValue,
) -> Result<JsValue, JsError> {
    let backup: Data = read(backup)?;
    let current: Data = read(current)?;
    let options: ImportOptions = read(options)?;
    write(&taskies_backup::plan(&backup, &current, &options))
}
