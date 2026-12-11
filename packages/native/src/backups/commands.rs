//! The backup file commands every Tauri app registers (`NativeShelf` in the web app). Picking a
//! folder is the desktop app's own (`apps/dap/src/backups.rs`).

use std::path::PathBuf;

use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, Runtime};

use crate::backups::files::{self, Entry, Folder};

/// The header that names the file of a `backup_write` body.
const NAME: &str = "x-backup-name";

/// The app's data folder.
pub fn data<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|error| error.to_string())
}

fn logged<T>(result: Result<T, String>, key: &'static str) -> Result<T, String> {
    if let Err(error) = &result {
        tracing::warn!(error = %error, "{key}");
    }
    result
}

#[tauri::command]
pub fn backup_folder<R: Runtime>(app: AppHandle<R>) -> Result<Folder, String> {
    Ok(files::folder(&data(&app)?))
}

#[tauri::command]
pub async fn backup_list<R: Runtime>(app: AppHandle<R>) -> Result<Vec<Entry>, String> {
    logged(
        files::open(&data(&app)?).and_then(|folder| files::list(&folder)),
        "native.backups.list.failed",
    )
}

/// The body is the file's bytes; the `x-backup-name` header names it.
#[tauri::command]
pub async fn backup_write<R: Runtime>(
    app: AppHandle<R>,
    request: Request<'_>,
) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Send the backup as raw bytes.".to_owned());
    };
    let name = request
        .headers()
        .get(NAME)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| format!("Name the backup in the `{NAME}` header."))?;
    logged(
        files::open(&data(&app)?).and_then(|folder| files::write(&folder, name, bytes)),
        "native.backups.write.failed",
    )
}

#[tauri::command]
pub async fn backup_read<R: Runtime>(app: AppHandle<R>, name: String) -> Result<Response, String> {
    logged(
        files::open(&data(&app)?).and_then(|folder| files::read(&folder, &name)),
        "native.backups.read.failed",
    )
    .map(Response::new)
}

#[tauri::command]
pub async fn backup_remove<R: Runtime>(app: AppHandle<R>, name: String) -> Result<(), String> {
    logged(
        files::open(&data(&app)?).and_then(|folder| files::remove(&folder, &name)),
        "native.backups.remove.failed",
    )
}
