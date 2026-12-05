//! The tray icon and the main window's life: closing the window hides it, so reminders and
//! timers keep running, and the tray's Quit ends the app. A running timer shows next to the icon
//! (`tray_timer`), and the tray's Stop timer asks the web app to stop it (`timer-stop`).

#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem};
#[cfg(desktop)]
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, Runtime, Window, WindowEvent};
#[cfg(desktop)]
use tauri::{Emitter, State};

const MAIN: &str = "main";

/// The event the tray's Stop timer sends to the web app.
#[cfg(desktop)]
pub const TIMER_STOP: &str = "timer-stop";

/// The tray's Stop timer item, enabled while a timer runs.
#[cfg(desktop)]
pub struct StopItem<R: Runtime>(pub MenuItem<R>);

/// Shows, unminimizes, and focuses the main window.
pub fn show<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN) {
        #[cfg(desktop)]
        let shown = window
            .show()
            .and_then(|()| window.unminimize())
            .and_then(|()| window.set_focus());
        #[cfg(mobile)]
        let shown = window.show();
        if let Err(error) = shown {
            tracing::warn!(error = %error, "native.window.show.failed");
        }
    }
}

#[cfg(desktop)]
pub fn create<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "show", "Show Taskies", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop timer", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &stop, &quit])?;
    app.manage(StopItem(stop));
    let mut tray = TrayIconBuilder::with_id(MAIN)
        .tooltip("Taskies")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show(app),
            "stop" => {
                if let Err(error) = app.emit(TIMER_STOP, ()) {
                    tracing::warn!(error = %error, "native.tray.stop.failed");
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                show(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Closing the main window hides it on desktop; the tray brings it back.
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event
        && cfg!(desktop)
        && window.label() == MAIN
    {
        api.prevent_close();
        if let Err(error) = window.hide() {
            tracing::warn!(error = %error, "native.window.hide.failed");
        }
    }
}

/// Shows a running timer next to the tray icon (`"Write report 0:25"`), or clears it with `null`.
#[cfg(desktop)]
#[tauri::command]
pub fn tray_timer<R: Runtime>(
    app: AppHandle<R>,
    stop: State<'_, StopItem<R>>,
    label: Option<String>,
) -> Result<(), String> {
    let failed = |error: tauri::Error| {
        tracing::warn!(error = %error, "native.tray.timer.failed");
        "The tray could not be updated.".to_owned()
    };
    if let Some(tray) = app.tray_by_id(MAIN) {
        let tooltip = label
            .as_deref()
            .map_or_else(|| "Taskies".to_owned(), |label| format!("Taskies: {label}"));
        tray.set_tooltip(Some(tooltip)).map_err(failed)?;
        tray.set_title(label.as_deref()).map_err(failed)?;
    }
    stop.0.set_enabled(label.is_some()).map_err(failed)
}
