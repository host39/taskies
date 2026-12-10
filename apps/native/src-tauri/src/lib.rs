//! Taskies for desktop and mobile (`apps/native/README.md`): a Tauri 2 shell around the web app,
//! with the SQLite store, the tray, and outbound HTTP for sync servers that send no CORS headers.

#[cfg(target_os = "android")]
mod alarms;
mod commands;
#[cfg(desktop)]
mod mcp;
mod notify;
mod store;
mod tls;
mod tray;
#[cfg(target_os = "android")]
mod widgets;

use tauri::Manager;
use tracing_subscriber::EnvFilter;

pub use crate::store::{Store, StoreError};

/// The argument start on login passes: the app starts in the tray, without a window.
#[cfg(desktop)]
const HIDDEN: &str = "--hidden";

/// The store file in the app's data folder (`$XDG_DATA_HOME/app.taskies` on Linux).
const STORE_FILE: &str = "taskies.sqlite3";

/// Only the person's own account may read the data folder: the store holds sync credentials
/// (`docs/sync.md`, "Accounts").
fn private(folder: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = folder;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before any HTTP client: fetches prefer hybrid post-quantum key exchange.
    tls::install();
    // `taskies --mcp`: the stdio bridge for AI apps, before anything writes to stdout.
    #[cfg(desktop)]
    if std::env::args().any(|arg| arg == "--mcp") {
        if let Err(error) = mcp::bridge() {
            tracing::error!(error = %error, "native.mcp.bridge.failed");
            std::process::exit(1);
        }
        return;
    }
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    let builder = tauri::Builder::default();
    // A second launch shows the running window instead of opening the store twice.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // Started on login: stay in the tray. Started by hand: show the window.
            if !args.iter().any(|arg| arg == HIDDEN) {
                tray::show(app);
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN]),
        ));

    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_notification::init());
    // Home screen widgets (`docs/widgets.md`).
    #[cfg(target_os = "android")]
    let builder = builder.plugin(widgets::init());
    // Reminders that ring like an alarm (`docs/reminders.md`).
    #[cfg(target_os = "android")]
    let builder = builder.plugin(alarms::init());

    let result = builder
        .plugin(tauri_plugin_http::init())
        .setup(|app| {
            let folder = app.path().app_data_dir()?;
            std::fs::create_dir_all(&folder)?;
            private(&folder)?;
            let store = Store::open(&folder.join(STORE_FILE))?;
            tracing::info!(folder = %folder.display(), "native.store.opened");
            app.manage(store);
            #[cfg(desktop)]
            app.manage(mcp::Server::default());
            #[cfg(desktop)]
            {
                tray::create(app.handle())?;
                // The window starts hidden (`tauri.conf.json`), so start on login never flashes it.
                if !std::env::args().any(|arg| arg == HIDDEN) {
                    tray::show(app.handle());
                }
            }
            #[cfg(mobile)]
            tray::show(app.handle());
            Ok(())
        })
        .on_window_event(tray::on_window_event)
        .invoke_handler(tauri::generate_handler![
            commands::store_load,
            commands::store_load_device,
            commands::store_write,
            commands::blob_get,
            commands::blob_put,
            commands::blob_delete,
            commands::blob_ids,
            notify::notify,
            #[cfg(desktop)]
            tray::tray_timer,
            #[cfg(desktop)]
            mcp::mcp_start,
            #[cfg(desktop)]
            mcp::mcp_stop,
            #[cfg(desktop)]
            mcp::mcp_reply,
        ])
        .run(tauri::generate_context!());
    if let Err(error) = result {
        tracing::error!(error = %error, "native.app.failed");
        std::process::exit(1);
    }
}
