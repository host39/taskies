//! Picking the folder of app backups on the desktop (`docs/backup.md`, "App Backups"): the
//! system folder dialog, which the web app cannot open itself. The file commands are shared
//! (`taskies_native::backups::commands`).

use taskies_native::backups::commands::data;
use taskies_native::backups::files::{self, Folder};
use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::DialogExt;

/// Asks for a folder in the system dialog and keeps it; `None` when the person cancels.
#[tauri::command]
pub(crate) async fn backup_pick<R: Runtime>(app: AppHandle<R>) -> Result<Option<Folder>, String> {
    let Some(picked) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|error| error.to_string())?;
    tracing::info!(folder = %path.display(), "native.backups.folder.picked");
    files::choose(&data(&app)?, &path).map(Some)
}

/// Goes back to the default folder. Files in the picked folder stay where they are.
#[tauri::command]
pub(crate) fn backup_reset<R: Runtime>(app: AppHandle<R>) -> Result<Folder, String> {
    files::reset(&data(&app)?)
}
