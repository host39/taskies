//! Taskies for Linux, Windows, and macOS (`apps/dap/README.md`): the web app in a Tauri 2
//! window, with the shared store (`packages/native`), the tray, notifications, start on login,
//! the local MCP server for AI apps, app backups in a picked folder, and the loopback redirect of OpenID Connect sign-in.

// Hides the extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backups;
mod mcp;
mod notify;
mod oidc;
mod tray;

use taskies_native::backups::commands as backup_commands;
use taskies_native::commands;
use tauri::Manager;

/// The argument start on login passes: the app starts in the tray, without a window.
const HIDDEN: &str = "--hidden";

fn main() {
    // Before any HTTP client: fetches prefer hybrid post-quantum key exchange.
    taskies_native::tls::install();
    // `taskies --mcp`: the stdio bridge for AI apps, before anything writes to stdout.
    if std::env::args().any(|arg| arg == "--mcp") {
        if let Err(error) = mcp::bridge() {
            tracing::error!(error = %error, "native.mcp.bridge.failed");
            std::process::exit(1);
        }
        return;
    }
    taskies_native::logging();

    let result = tauri::Builder::default()
        // A second launch shows the running window instead of opening the store twice.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // Started on login: stay in the tray. Started by hand: show the window.
            if !args.iter().any(|arg| arg == HIDDEN) {
                taskies_native::show(app);
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN]),
        ))
        .plugin(tauri_plugin_http::init())
        // The system folder dialog of app backups (`src/backups.rs`); the web app cannot open it.
        .plugin(tauri_plugin_dialog::init())
        // OpenID Connect sign-in opens the provider in the system browser (`src/oidc.rs`).
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            taskies_native::open(app.handle())?;
            app.manage(mcp::Server::default());
            app.manage(oidc::Listener::default());
            tray::create(app.handle())?;
            // The window starts hidden (`tauri.conf.json`), so start on login never flashes it.
            if !std::env::args().any(|arg| arg == HIDDEN) {
                taskies_native::show(app.handle());
            }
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
            tray::tray_timer,
            mcp::mcp_start,
            mcp::mcp_stop,
            mcp::mcp_reply,
            oidc::oidc_listen,
            backup_commands::backup_folder,
            backups::backup_pick,
            backups::backup_reset,
            backup_commands::backup_list,
            backup_commands::backup_write,
            backup_commands::backup_read,
            backup_commands::backup_remove,
        ])
        .run(tauri::generate_context!());
    if let Err(error) = result {
        tracing::error!(error = %error, "native.app.failed");
        std::process::exit(1);
    }
}
