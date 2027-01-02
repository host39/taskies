//! Scheduled app backups while the app is closed (`docs/backup.md`, "App Backups"):
//! `BackupWorker.kt` runs every hour or so under WorkManager, where Android allows it, and calls
//! [`Java_app_taskies_BackupNative_run`], which runs the backup if it is due
//! (`taskies_native::backups::run`).

use std::path::PathBuf;

use jni::EnvUnowned;
use jni::errors::{Result, ThrowRuntimeExAndDefault};
use jni::objects::{JClass, JString};
use jni::sys::jlong;
use taskies_native::Store;
use taskies_native::backups::run::{Outcome, due};

/// `BackupNative.run(dataDir, now)`: `not-due`, `written <name>`, or `failed <reason>`.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_BackupNative_run<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    data: JString<'local>,
    now: jlong,
) -> JString<'local> {
    env.with_env(|env| -> Result<_> {
        let answer = match data.try_to_string(env) {
            Ok(data) => run(PathBuf::from(data), now),
            Err(error) => format!("failed {error}"),
        };
        env.new_string(answer)
    })
    .resolve::<ThrowRuntimeExAndDefault>()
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
