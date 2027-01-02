//! App backup files on disk (`docs/backup.md`, "App Backups"): the folder, and the files in it
//! named like backups. The web app's `NativeShelf`
//! (`apps/web/src/backups/native.ts`) reaches them through `crate::backups::commands`, and the
//! Android background run (`crate::backups::run`) writes them directly.
//!
//! The folder is `backups` in the app's data folder until the person picks another one on the
//! desktop; the choice is kept in the file `backup-folder` next to the store. The web app never
//! names a path: it can only touch files named like backups in that folder.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;

/// The file in the app's data folder that names a picked folder.
const CHOICE: &str = "backup-folder";

/// One backup file.
#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct Entry {
    pub name: String,
    pub size: u64,
}

impl Entry {
    /// When the backup was made, from its name.
    pub fn created_at(&self) -> i64 {
        parse_name(&self.name).map_or(0, |(created, _)| created)
    }
}

/// Where backups go, as the settings page shows it.
#[derive(Debug, Eq, PartialEq, Serialize)]
pub struct Folder {
    pub path: String,
    /// True for the default folder in the app's data folder.
    pub default: bool,
}

pub fn is_device_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn parse_name(name: &str) -> Option<(i64, Option<&str>)> {
    let rest = name.strip_prefix("taskies-backup-")?;
    let stem = rest
        .strip_suffix(".zip.age")
        .or_else(|| rest.strip_suffix(".zip"))?;
    let mut parts = stem.split('-');
    let time = parts.next()?;
    if time.is_empty() || !time.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let created = time.parse().ok()?;
    let device = parts.next();
    if device.is_some_and(|id| !is_device_id(id))
        || parts.next().is_some_and(|nonce| !is_device_id(nonce))
        || parts.next().is_some()
    {
        return None;
    }
    Some((created, device))
}

pub fn is_backup(name: &str) -> bool {
    parse_name(name).is_some()
}

pub fn name(created_at: i64, encrypted: bool, device_id: &str) -> String {
    format!(
        "taskies-backup-{created_at}-{device_id}.zip{}",
        if encrypted { ".age" } else { "" }
    )
}

/// The picked folder, or the default one, for the app data folder `data`.
pub fn folder(data: &Path) -> Folder {
    let picked = fs::read_to_string(data.join(CHOICE))
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty());
    match picked {
        Some(path) => Folder {
            path,
            default: false,
        },
        None => Folder {
            path: data.join("backups").display().to_string(),
            default: true,
        },
    }
}

/// Keeps `path` as the backup folder.
pub fn choose(data: &Path, path: &Path) -> Result<Folder, String> {
    fs::write(data.join(CHOICE), path.display().to_string()).map_err(|error| error.to_string())?;
    Ok(folder(data))
}

/// Back to the default folder. Files in the picked folder stay where they are.
pub fn reset(data: &Path) -> Result<Folder, String> {
    match fs::remove_file(data.join(CHOICE)) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    Ok(folder(data))
}

/// The backup folder, made when it is missing.
pub fn open(data: &Path) -> Result<PathBuf, String> {
    let path = PathBuf::from(folder(data).path);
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

/// The backups in `folder`, newest first.
pub fn list(folder: &Path) -> Result<Vec<Entry>, String> {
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
    found.sort_by_key(|entry| std::cmp::Reverse(entry.created_at()));
    Ok(found)
}

/// Writes to a temporary file, flushes, then renames, so a crash never leaves half a backup
/// under a backup's name.
pub fn write(folder: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    let target = file(folder, name)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".taskies-backup-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o600));
    }
    let result = (|| {
        let mut partial = builder.tempfile_in(folder)?;
        partial.write_all(bytes)?;
        partial.as_file().sync_all()?;
        if parse_name(name).is_some_and(|(_, device)| device.is_some()) {
            partial
                .persist_noclobber(target)
                .map_err(|error| error.error)?;
        } else {
            partial.persist(target).map_err(|error| error.error)?;
        }
        Ok::<(), std::io::Error>(())
    })();
    result.map_err(|error| error.to_string())
}

pub fn read(folder: &Path, name: &str) -> Result<Vec<u8>, String> {
    fs::read(file(folder, name)?).map_err(|_| "That backup is gone.".to_owned())
}

pub fn remove(folder: &Path, name: &str) -> Result<(), String> {
    match fs::remove_file(file(folder, name)?) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub fn owned(folder: &Path, device_id: &str) -> Result<Vec<Entry>, String> {
    Ok(list(folder)?
        .into_iter()
        .filter(|file| {
            file.size > 0 && parse_name(&file.name).and_then(|(_, id)| id) == Some(device_id)
        })
        .collect())
}

pub fn prune(folder: &Path, keep: usize, device_id: &str) -> Result<(), String> {
    let backups = owned(folder, device_id)?;
    let count = keep.max(1);
    if backups.len() <= count {
        return Ok(());
    }
    let smallest = backups[..count]
        .iter()
        .map(|backup| backup.size)
        .min()
        .unwrap_or(0);
    for entry in &backups[count..] {
        if entry.size <= smallest.saturating_mul(2) {
            remove(folder, &entry.name)?;
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
#[path = "../../tests/backups/permissions.rs"]
mod permissions;

#[cfg(test)]
#[path = "../../tests/backups/retention.rs"]
mod retention;

#[cfg(test)]
mod tests {
    use super::*;

    const DEVICE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    pub(crate) fn scratch(tag: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("taskies-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).expect("folder");
        folder
    }

    #[test]
    fn takes_only_backup_names() {
        assert!(is_backup("taskies-backup-1765432100000.zip"));
        assert!(is_backup(&name(1, true, DEVICE)));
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
    fn writes_lists_prunes_and_refuses_other_files() {
        let folder = scratch("backup-files");
        write(&folder, &name(5, false, DEVICE), b"zip").expect("write");
        write(&folder, &name(20, true, DEVICE), b"age!").expect("write");
        write(&folder, &name(9, false, DEVICE), b"zip").expect("write");
        fs::write(folder.join("other.txt"), b"x").expect("other");
        let names: Vec<String> = list(&folder)
            .expect("list")
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(
            names,
            vec![
                name(20, true, DEVICE),
                name(9, false, DEVICE),
                name(5, false, DEVICE)
            ]
        );
        prune(&folder, 2, DEVICE).expect("prune");
        assert_eq!(list(&folder).expect("list").len(), 2);
        assert!(folder.join("other.txt").exists());
        assert!(write(&folder, "../escape.zip", b"x").is_err());
        assert!(read(&folder, "other.txt").is_err());
        fs::remove_dir_all(&folder).expect("cleanup");
    }

    #[test]
    fn keeps_the_picked_folder() {
        let data = scratch("backup-choice");
        assert!(folder(&data).default);
        let picked = choose(&data, Path::new("/mnt/backups")).expect("choose");
        assert_eq!(picked.path, "/mnt/backups");
        assert!(!picked.default);
        assert!(reset(&data).expect("reset").default);
        fs::remove_dir_all(&data).expect("cleanup");
    }
}
