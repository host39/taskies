//! Quick capture (`docs/capture.md`): a global shortcut, the tray's Add task, or `taskies
//! --capture` opens a small centered window with one focused field. The web app in that window
//! sends the text to the main window, which adds the task, then hides it.

use tauri::plugin::TauriPlugin;
use tauri::{
    AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

/// The capture window's label (`apps/web/src/capture/desktop.ts`).
const CAPTURE: &str = "capture";

/// The argument that opens quick capture, for a system shortcut where the global one cannot be
/// registered (Wayland).
pub(crate) const ARGUMENT: &str = "--capture";

/// The global shortcut: Ctrl+Shift+Space, Cmd+Shift+Space on macOS.
const SHORTCUT: &str = "CommandOrControl+Shift+Space";

/// The event that tells the capture window it was shown again.
const OPEN: &str = "capture-open";

/// The global shortcut plugin; pressing the shortcut opens quick capture.
pub(crate) fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                open(app);
            }
        })
        .build()
}

/// Registers the shortcut. Another app may hold it, or the system may not allow it (Wayland):
/// the app runs on without it.
pub(crate) fn register<R: Runtime>(app: &AppHandle<R>) {
    if let Err(error) = app.global_shortcut().register(SHORTCUT) {
        tracing::warn!(error = %error, shortcut = SHORTCUT, "native.capture.shortcut.failed");
    }
}

/// Shows the capture window, made on first use, centered and focused.
pub(crate) fn open<R: Runtime>(app: &AppHandle<R>) {
    let window = match app.get_webview_window(CAPTURE) {
        Some(window) => window,
        None => match build(app) {
            Ok(window) => window,
            Err(error) => {
                tracing::warn!(error = %error, "native.capture.window.failed");
                return;
            }
        },
    };
    let shown = window
        .center()
        .and_then(|()| window.show())
        .and_then(|()| window.set_focus())
        .and_then(|()| window.emit_to(CAPTURE, OPEN, ()));
    if let Err(error) = shown {
        tracing::warn!(error = %error, "native.capture.show.failed");
    }
}

fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    WebviewWindowBuilder::new(app, CAPTURE, WebviewUrl::App("index.html".into()))
        .title("Add task")
        .inner_size(600.0, 80.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .center()
        .build()
}

/// The capture window hides when it loses focus, like a launcher.
pub(crate) fn on_blur<R: Runtime>(window: &tauri::Window<R>, focused: bool) {
    if !focused
        && window.label() == CAPTURE
        && let Err(error) = window.hide()
    {
        tracing::warn!(error = %error, "native.capture.hide.failed");
    }
}
