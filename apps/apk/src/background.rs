//! Scheduled app backups while the app is closed (`docs/backup.md`, "App Backups"):
//! `BackupWorker.kt` runs every hour or so under WorkManager, where Android allows it, and calls
//! [`Java_app_taskies_BackupNative_run`], which runs the backup if it is due
//! (`taskies_native::backups::run`).

use std::path::PathBuf;

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::{jlong, jstring};
use taskies_native::Store;
use taskies_native::backups::run::{Outcome, due};

/// `BackupNative.run(dataDir, now)`: `not-due`, `written <name>`, or `failed <reason>`.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_taskies_BackupNative_run<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    data: JString<'local>,
    now: jlong,
) -> jstring {
    let answer = match env.get_string(&data) {
        Ok(data) => run(PathBuf::from(String::from(data)), now),
        Err(error) => format!("failed {error}"),
    };
    env.new_string(answer)
        .map(|text| text.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

fn run(data: PathBuf, now: i64) -> String {
    let store = match Store::open(&taskies_native::store_path(&data)) {
        Ok(store) => store,
        Err(error) => return format!("failed {error}"),
    };
    match due(&data, &store, env!("CARGO_PKG_VERSION"), now) {
        Outcome::NotDue => "not-due".to_owned(),
        Outcome::Written(name) => format!("written {name}"),
        Outcome::Failed(error) => format!("failed {error}"),
    }
}
