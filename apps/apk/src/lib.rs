//! Taskies for Android (`apps/apk/README.md`): the web app in a Tauri 2 web view, with the shared
//! store (`packages/native`), scheduled reminder notifications, alarms, home screen widgets,
//! scheduled backups and sync while the app is closed, and security keys through Credential Manager.
//! The Android Studio project is `gen/android`.

#[cfg(target_os = "android")]
mod alarms;
#[cfg(target_os = "android")]
mod attachment;
#[cfg(target_os = "android")]
mod background;
#[cfg(target_os = "android")]
mod credentials;
#[cfg(target_os = "android")]
mod davx;
#[cfg(target_os = "android")]
mod sync;
#[cfg(target_os = "android")]
mod widgets;

use taskies_native::backups::{commands as backup_commands, run as backup_run};
use taskies_native::{commands, keys};

/// The app's configuration and the web build.
fn context() -> tauri::Context {
    let mut context = tauri::generate_context!();
    if cfg!(target_os = "android") {
        // Tauri's build-time config adds the filter to every activity with a closing tag.
        // The manifest owns registration, while the plugin still needs the scheme at runtime.
        context.config_mut().plugins.0.insert(
            "deep-link".to_owned(),
            serde_json::json!({"mobile": [{"scheme": ["app.taskies"], "appLink": false}]}),
        );
    }
    context
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before any HTTP client: fetches prefer hybrid post-quantum key exchange.
    taskies_native::tls::install();
    taskies_native::logging();
    let builder = tauri::Builder::default().plugin(tauri_plugin_notification::init());
    // Home screen widgets (`docs/widgets.md`) and reminders that ring like an alarm
    // (`docs/reminders.md`).
    // Security keys and passkeys that unlock end-to-end encryption (`docs/e2ee.md`).
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(widgets::init())
        .plugin(alarms::init())
        .plugin(attachment::init())
        .plugin(credentials::init())
        .plugin(davx::init());

    let result = builder
        .plugin(tauri_plugin_http::init())
        // OpenID Connect sign-in: the provider opens in the system browser and comes back through
        // the app link `app.taskies:/oidc` (`docs/sync.md`).
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            taskies_native::open(app.handle())?;
            taskies_native::attachment::clean(app.handle());
            taskies_native::show(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::store_load,
            commands::store_load_device,
            commands::store_create_secret,
            commands::store_write,
            commands::blob_get,
            commands::blob_put,
            commands::blob_delete,
            commands::blob_ids,
            keys::key_load,
            keys::key_save,
            keys::key_remove,
            #[cfg(target_os = "android")]
            attachment::open_attachment,
            backup_commands::backup_folder,
            backup_commands::backup_list,
            backup_commands::backup_write,
            backup_commands::backup_read,
            backup_commands::backup_remove,
            backup_run::backup_schedule_get,
            backup_run::backup_schedule_save,
        ])
        .run(context());
    if let Err(error) = result {
        tracing::error!(error = %error, "native.app.failed");
        std::process::exit(1);
    }
}
