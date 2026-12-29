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

/// The alarm receiver can project the domain's local windows without opening a WebView.
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_taskies_QuietWindowNative_project<'local>(
    mut env: jni::EnvUnowned<'local>,
    _class: jni::objects::JClass<'local>,
    after: jni::objects::JString<'local>,
    until: jni::objects::JString<'local>,
    settings: jni::objects::JString<'local>,
) -> jni::objects::JString<'local> {
    use jni::errors::{Result, ThrowRuntimeExAndDefault};
    use jni::objects::JString;
    use taskies_domain::reminders::{Options, QuietHours};

    env.with_env(|env| -> Result<_> {
        let after = after.try_to_string(env)?;
        let until = until.try_to_string(env)?;
        let settings = settings.try_to_string(env)?;
        let Ok(hours) = serde_json::from_str::<QuietHours>(&settings) else {
            return Ok(JString::null());
        };
        let options = Options {
            quiet_hours: Some(hours),
            ..Options::default()
        };
        match (after.parse(), until.parse()) {
            (Ok(after), Ok(until)) => {
                match serde_json::to_string(&options.quiet_windows(after, until)) {
                    Ok(windows) => env.new_string(windows),
                    Err(_) => Ok(JString::null()),
                }
            }
            _ => Ok(JString::null()),
        }
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
