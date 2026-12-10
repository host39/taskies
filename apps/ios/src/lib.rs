//! Taskies for iOS (`apps/ios/README.md`): the web app in a Tauri 2 web view, with the shared
//! store (`packages/native`) and scheduled reminder notifications. Builds only on macOS with
//! Xcode; CI checks that it compiles.

use taskies_native::commands;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before any HTTP client: fetches prefer hybrid post-quantum key exchange.
    taskies_native::tls::install();
    taskies_native::logging();
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_http::init())
        // OpenID Connect sign-in: the provider opens in the system browser and comes back through
        // the app link `app.taskies:/oidc` (`docs/sync.md`).
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            taskies_native::open(app.handle())?;
            taskies_native::show(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::store_load,
            commands::store_load_device,
            commands::store_write,
            commands::blob_get,
            commands::blob_put,
            commands::blob_delete,
            commands::blob_ids,
        ])
        .run(tauri::generate_context!());
    if let Err(error) = result {
        tracing::error!(error = %error, "native.app.failed");
        std::process::exit(1);
    }
}
