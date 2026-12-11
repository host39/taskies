//! The folder of scheduled app backups on the desktop (`docs/backup.md`, "App Backups"): the
//! web app's `NativeShelf` (`apps/web/src/backups/native.ts`) lists, writes, reads, and deletes
//! backup files here. The folder is `backups` in the app's data folder until the person picks
//! another one in a system dialog; the choice is kept in the file `backup-folder` next to the
//! store. The web app never names a path: it can only touch files named like backups
//! (`taskies-backup-<ms>.zip` or `.zip.age`) in the folder the person picked.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_dialog::DialogExt;

/// The file in the app's data folder that names a picked folder.
const CHOICE: &str = "backup-folder";
/// The header that names the file of a `backup_write` body.
const NAME: &str = "x-backup-name";

/// One backup file.
#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct Entry {
    name: String,
    size: u64,
}

/// Where backups go, as the settings page shows it.
#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct Folder {
    path: String,
    /// True for the default folder in the app's data folder.
    default: bool,
}

/// `taskies-backup-<digits>.zip`, optionally `.age`: no separators, no other files.
pub fn is_backup(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("taskies-backup-") else {
        return false;
    };
    let digits = rest
        .strip_suffix(".zip.age")
        .or_else(|| rest.strip_suffix(".zip"));
    digits.is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

fn data<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|error| error.to_string())
}

/// The picked folder, or the default one.
fn folder<R: Runtime>(app: &AppHandle<R>) -> Result<Folder, String> {
    let data = data(app)?;
    let picked = fs::read_to_string(data.join(CHOICE))
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty());
    Ok(match picked {
        Some(path) => Folder {
            path,
            default: false,
        },
        None => Folder {
            path: data.join("backups").display().to_string(),
            default: true,
        },
    })
}

/// The backup folder, made when it is missing.
fn open<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let path = PathBuf::from(folder(app)?.path);
    fs::create_dir_all(&path).map_err(|error| {
        format!(
            "The backup folder {} cannot be used: {error}",
            path.display()
        )
    })?;
    Ok(path)
}

fn file(folder: &Path, name: &str) -> Result<PathBuf, String> {
    if is_backup(name) {
        Ok(folder.join(name))
    } else {
        Err(format!("`{name}` is not a backup file name."))
    }
}

fn logged<T>(result: Result<T, String>, key: &'static str) -> Result<T, String> {
    if let Err(error) = &result {
        tracing::warn!(error = %error, "{key}");
    }
    result
}

#[tauri::command]
pub fn backup_folder<R: Runtime>(app: AppHandle<R>) -> Result<Folder, String> {
    folder(&app)
}

/// Asks for a folder in the system dialog and keeps it; `None` when the person cancels.
#[tauri::command]
pub async fn backup_pick<R: Runtime>(app: AppHandle<R>) -> Result<Option<Folder>, String> {
    let Some(picked) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|error| error.to_string())?;
    fs::write(data(&app)?.join(CHOICE), path.display().to_string())
        .map_err(|error| error.to_string())?;
    tracing::info!(folder = %path.display(), "native.backups.folder.picked");
    folder(&app).map(Some)
}

/// Goes back to the default folder. Files in the picked folder stay where they are.
#[tauri::command]
pub fn backup_reset<R: Runtime>(app: AppHandle<R>) -> Result<Folder, String> {
    match fs::remove_file(data(&app)?.join(CHOICE)) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    folder(&app)
}

#[tauri::command]
pub async fn backup_list<R: Runtime>(app: AppHandle<R>) -> Result<Vec<Entry>, String> {
    logged(list(&open(&app)?), "native.backups.list.failed")
}

fn list(folder: &Path) -> Result<Vec<Entry>, String> {
    let mut found = Vec::new();
    for entry in fs::read_dir(folder).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = entry.metadata().map_err(|error| error.to_string())?;
        if meta.is_file() && is_backup(&name) {
            found.push(Entry {
                name,
                size: meta.len(),
            });
        }
    }
    Ok(found)
}

/// The body is the file's bytes; the `x-backup-name` header names it. Written to a temporary
/// file, flushed, then renamed, so a crash never leaves half a backup under a backup's name.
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
        write(&open(&app)?, name, bytes),
        "native.backups.write.failed",
    )
}

fn write(folder: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    let target = file(folder, name)?;
    let partial = folder.join(format!(".{name}.partial"));
    let result = (|| {
        let mut out = fs::File::create(&partial)?;
        out.write_all(bytes)?;
        out.sync_all()?;
        fs::rename(&partial, &target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn backup_read<R: Runtime>(app: AppHandle<R>, name: String) -> Result<Response, String> {
    let path = file(&open(&app)?, &name)?;
    logged(
        fs::read(path).map_err(|_| "That backup is gone.".to_owned()),
        "native.backups.read.failed",
    )
    .map(Response::new)
}

#[tauri::command]
pub async fn backup_remove<R: Runtime>(app: AppHandle<R>, name: String) -> Result<(), String> {
    let path = file(&open(&app)?, &name)?;
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => logged(Err(error.to_string()), "native.backups.remove.failed"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_backup_names() {
        assert!(is_backup("taskies-backup-1765432100000.zip"));
        assert!(is_backup("taskies-backup-1.zip.age"));
        for name in [
            "taskies-backup-.zip",
            "taskies-backup-12.zip.age.txt",
            "taskies-backup-1/../x.zip",
            "../taskies-backup-1.zip",
            "taskies-backup-1a.zip",
            "notes.txt",
            ".taskies-backup-1.zip.partial",
        ] {
            assert!(!is_backup(name), "{name}");
        }
    }

    #[test]
    fn writes_lists_and_refuses_other_files() {
        let folder = std::env::temp_dir().join(format!("taskies-backups-{}", std::process::id()));
        fs::create_dir_all(&folder).expect("folder");
        write(&folder, "taskies-backup-5.zip", b"zip").expect("write");
        fs::write(folder.join("other.txt"), b"x").expect("other");
        assert_eq!(
            list(&folder).expect("list"),
            vec![Entry {
                name: "taskies-backup-5.zip".to_owned(),
                size: 3
            }]
        );
        assert!(write(&folder, "../escape.zip", b"x").is_err());
        assert!(file(&folder, "other.txt").is_err());
        fs::remove_dir_all(&folder).expect("cleanup");
    }
}
