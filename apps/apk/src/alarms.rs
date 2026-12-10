//! Reminders that ring like an alarm on Android (`docs/reminders.md`). The scheduling, the
//! notifications, the lock screen alarm, and the commands the web app calls (`schedule`,
//! `pending`, `access`, `settings`) are Kotlin, in `gen/android` (`Alarms.kt`, `AlarmPlugin.kt`);
//! this plugin only registers that class, so `plugin:alarms|<command>` reaches it.

use tauri::Runtime;
use tauri::plugin::{Builder, TauriPlugin};

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("alarms")
        .setup(|_app, api| {
            api.register_android_plugin("app.taskies", "AlarmPlugin")?;
            Ok(())
        })
        .build()
}
