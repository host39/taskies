//! Temporary plaintext is created only when a person opens a file in another app.

use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::ipc::Request;
use tauri::{AppHandle, Manager, Runtime};
use tempfile::TempDir;

use crate::attachment_policy::{external_image, safe_name};
use crate::commands::bytes;

const FOLDER: &str = "opened-attachments";
const LIFETIME: Duration = Duration::from_secs(10 * 60);
const MAX_BYTES: usize = 25 * 1024 * 1024;

pub struct Opened {
    dir: TempDir,
    pub path: PathBuf,
}

impl fmt::Debug for Opened {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.debug_struct("Opened").finish_non_exhaustive()
    }
}

impl Opened {
    /// Give the receiving program time to read the file. Failed opens drop it immediately.
    pub fn expire(self) {
        std::thread::spawn(move || {
            std::thread::sleep(LIFETIME);
            drop(self.dir);
        });
    }
}

fn stage_file(cache: &Path, name: &str, data: &[u8]) -> Result<Opened, String> {
    if data.len() > MAX_BYTES || !safe_name(name) {
        return Err("Invalid attachment name or size.".into());
    }
    fs::create_dir_all(cache).map_err(|_| "Could not create the attachment cache.")?;
    let dir = tempfile::tempdir_in(cache).map_err(|_| "Could not prepare the attachment.")?;
    let path = dir.path().join(name);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&path)
        .and_then(|mut file| file.write_all(data))
        .map_err(|_| "Could not write the attachment.")?;
    Ok(Opened { dir, path })
}

pub fn stage<R: Runtime>(app: &AppHandle<R>, request: Request<'_>) -> Result<Opened, String> {
    let data = bytes(request.body(), "attachment")?;
    let encoded = request
        .headers()
        .get("x-attachment-name")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing attachment name.")?;
    let name = percent_encoding::percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|_| "Invalid attachment name.")?;
    let mime = request
        .headers()
        .get("x-attachment-type")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing attachment type.")?;
    if !external_image(&name, mime, &data) {
        return Err(
            "This attachment cannot be opened in another app. Save the file instead.".into(),
        );
    }
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| "Could not find the attachment cache.")?;
    stage_file(&cache.join(FOLDER), &name, &data)
}

/// Reclaim files left behind when the app exited before their timers fired.
pub fn clean<R: Runtime>(app: &AppHandle<R>) {
    if let Ok(cache) = app.path().app_cache_dir() {
        let folder = cache.join(FOLDER);
        if let Ok(entries) = fs::read_dir(folder) {
            for entry in entries.flatten() {
                if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::attachment::stage_file;

    #[test]
    fn stages_private_files_and_removes_a_failed_handoff() {
        let cache = tempfile::tempdir().expect("cache");
        assert!(stage_file(cache.path(), "../outside", b"no").is_err());
        assert!(stage_file(cache.path(), "folder\\file.txt", b"no").is_err());
        let opened = stage_file(cache.path(), "notes.txt", b"notes").expect("staged");
        let path = opened.path.clone();
        assert_eq!(std::fs::read(&path).expect("bytes"), b"notes");
        drop(opened);
        assert!(!path.exists());
    }
}
