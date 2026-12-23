//! Shared Rust for the Taskies Tauri apps (`packages/native/README.md`): the SQLite store, the
//! store commands the web app invokes, and the setup every shell runs (TLS, logging, the data
//! folder, the main window). Platform code stays in its app: the tray in `apps/dap`, the widgets and alarms in `apps/apk`.

pub mod attachment;
pub mod backups;
pub mod commands;
pub mod headless;
#[cfg(not(target_os = "ios"))]
pub mod keys;
pub mod store;
pub mod tls;

use tauri::{AppHandle, Manager, Runtime};
use tracing_subscriber::EnvFilter;

pub use crate::store::{Store, StoreError};

/// The label of the app's only window (`tauri.conf.json`).
pub const MAIN: &str = "main";

/// The store file in the app's data folder (`$XDG_DATA_HOME/app.taskies` on Linux).
const STORE_FILE: &str = "taskies.sqlite3";

/// Logs to stderr, filtered by `RUST_LOG` (default `info`).
pub fn logging() {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
}

/// The store file in the app data folder `data`.
pub fn store_path(data: &std::path::Path) -> std::path::PathBuf {
    data.join(STORE_FILE)
}

/// Opens the store in the app's data folder and hands it to the store commands.
pub fn open<R: Runtime>(app: &AppHandle<R>) -> Result<(), Box<dyn std::error::Error>> {
    let folder = app.path().app_data_dir()?;
    std::fs::create_dir_all(&folder)?;
    private(&folder)?;
    let store = Store::open(&store_path(&folder))?;
    tracing::info!(folder = %folder.display(), "native.store.opened");
    app.manage(store);
    Ok(())
}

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

/// Shows the main window; desktop shells also unminimize and focus it.
pub fn show<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN) {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let shown = window
            .show()
            .and_then(|()| window.unminimize())
            .and_then(|()| window.set_focus());
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let shown = window.show();
        if let Err(error) = shown {
            tracing::warn!(error = %error, "native.window.show.failed");
        }
    }
}
