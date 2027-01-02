//! Reminders that ring like an alarm on Android (`docs/reminders.md`). The scheduling, the
//! notifications, the lock screen alarm, and the commands the web app calls (`schedule`,
//! `pending`, `access`, `settings`) are Kotlin, in `gen/android` (`Alarms.kt`, `AlarmPlugin.kt`);
//! this plugin only registers that class, so `plugin:alarms|<command>` reaches it.

use tauri::Runtime;
use tauri::plugin::{Builder, TauriPlugin};

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("alarms")
        .setup(|_app, api| {
            api.register_android_plugin("app.taskies", "AlarmPlugin")?;
            Ok(())
        })
        .build()
}

/// The alarm receiver can project the domain's local windows without opening a WebView.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_QuietWindowNative_project<'local>(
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

/// Resolve a batch of interval reminders without opening the workspace or including task text.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_IntervalNative_project<'local>(
    mut env: jni::EnvUnowned<'local>,
    _class: jni::objects::JClass<'local>,
    probes: jni::objects::JString<'local>,
) -> jni::objects::JString<'local> {
    use jni::errors::{Result, ThrowRuntimeExAndDefault};
    use jni::objects::JString;
    use taskies_domain::reminders::interval_ticks;

    env.with_env(|env| -> Result<_> {
        let probes = probes.try_to_string(env)?;
        let Ok(probes) = serde_json::from_str::<Vec<serde_json::Value>>(&probes) else {
            return Ok(JString::null());
        };
        let ticks: Option<Vec<_>> = probes
            .into_iter()
            .map(|probe| {
                interval_ticks(
                    probe["at"].as_str()?.parse().ok()?,
                    u32::try_from(probe["minutes"].as_u64()?).ok()?,
                    probe["cursor"].as_str()?.parse().ok()?,
                )
            })
            .collect();
        match ticks.and_then(|rows| serde_json::to_string(&rows).ok()) {
            Some(rows) => env.new_string(rows),
            None => Ok(JString::null()),
        }
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// Resolve a choice before Android projects its local time in the device's current zone.
#[expect(
    unsafe_code,
    reason = "JNI requires an unmangled symbol for this Kotlin entry point"
)]
#[unsafe(no_mangle)]
pub(crate) extern "system" fn Java_app_taskies_SnoozeNative_plan<'local>(
    mut env: jni::EnvUnowned<'local>,
    _class: jni::objects::JClass<'local>,
    choice: jni::objects::JString<'local>,
    now: jni::objects::JString<'local>,
    reminder_time: jni::objects::JString<'local>,
) -> jni::objects::JString<'local> {
    use jni::errors::{Result, ThrowRuntimeExAndDefault};
    use jni::objects::JString;
    use taskies_domain::reminders::{Options, SnoozeChoice, snooze_target};

    env.with_env(|env| -> Result<_> {
        let choice = choice.try_to_string(env)?;
        let now = now.try_to_string(env)?;
        let reminder_time = reminder_time.try_to_string(env)?;
        let (Ok(choice), Ok(now)) = (serde_json::from_str::<SnoozeChoice>(&choice), now.parse())
        else {
            return Ok(JString::null());
        };
        let time = if choice != SnoozeChoice::Tomorrow || reminder_time.is_empty() {
            Options::default().time
        } else if let Ok(time) = reminder_time.parse() {
            time
        } else {
            return Ok(JString::null());
        };
        match snooze_target(choice, now, time)
            .and_then(|target| serde_json::to_string(&target).ok())
        {
            Some(target) => env.new_string(target),
            None => Ok(JString::null()),
        }
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
