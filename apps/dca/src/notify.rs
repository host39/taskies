//! Reminder notifications (`docs/reminders.md`). The web app decides when a task rings and asks
//! for a notification; the app shows it, also while the window is hidden, and sends what the
//! person pressed back as a `reminder-action` event. Linux notifications carry Open, Complete,
//! and Snooze; macOS and Windows show the title and text.

use serde::Deserialize;
use tauri::{AppHandle, Runtime};

/// One ringing task.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reminder {
    pub task_id: String,
    pub title: String,
    pub body: String,
    /// Stays on screen until handled (the five-times and nonstop ring modes).
    pub sticky: bool,
    /// Binds actions to the occurrence that raised the reminder.
    #[cfg(target_os = "linux")]
    pub occurrence: Option<String>,
}

/// What the person did: `open`, `complete`, `snooze`, or `dismiss`.
#[cfg(target_os = "linux")]
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    pub task_id: String,
    pub action: &'static str,
    pub occurrence: Option<String>,
}

#[cfg(target_os = "linux")]
pub const EVENT: &str = "reminder-action";

/// The web app's name for a notification server's action key.
#[cfg(target_os = "linux")]
fn action(key: &str) -> &'static str {
    match key {
        "complete" => "complete",
        "snooze" => "snooze",
        "__closed" => "dismiss",
        _ => "open",
    }
}

#[tauri::command]
pub async fn notify<R: Runtime>(app: AppHandle<R>, reminder: Reminder) -> Result<(), String> {
    show(app, reminder).map_err(|error| {
        tracing::warn!(error = %error, "native.notify.failed");
        "The notification could not be shown.".to_owned()
    })
}

/// A summary is plain notification text, independent from any task action.
#[tauri::command]
pub async fn notify_summary(body: String) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    let body = body
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    text_notification("Daily Summary", &body)
        .show()
        .map(|_| ())
        .map_err(|error| {
            tracing::warn!(error = %error, "native.notify.summary.failed");
            "The daily summary could not be shown.".to_owned()
        })
}

#[cfg(target_os = "linux")]
fn show<R: Runtime>(
    app: AppHandle<R>,
    reminder: Reminder,
) -> Result<(), notify_rust::error::Error> {
    use notify_rust::{Hint, Notification, Timeout, Urgency};
    use tauri::Emitter;

    let mut notification = Notification::new();
    notification
        .appname("Taskies")
        .summary(&reminder.title)
        .body(&reminder.body)
        .icon("app.taskies")
        .hint(Hint::Category("reminder".to_owned()))
        .action("default", "Open")
        .action("complete", "Complete")
        .action("snooze", "Snooze 15 min");
    if reminder.sticky {
        // The alarm sound of the freedesktop sound theme; the app beeps on its own as well.
        notification
            .urgency(Urgency::Critical)
            .timeout(Timeout::Never)
            .hint(Hint::SoundName("alarm-clock-elapsed".to_owned()));
    }
    let handle = notification.show()?;
    // Waiting blocks until the person acts or the notification closes.
    std::thread::spawn(move || {
        handle.wait_for_action(|key| {
            let action = Action {
                task_id: reminder.task_id.clone(),
                action: action(key),
                occurrence: reminder.occurrence.clone(),
            };
            if action.action == "open" {
                taskies_native::show(&app);
            }
            if let Err(error) = app.emit(EVENT, action) {
                tracing::warn!(error = %error, "native.notify.emit.failed");
            }
        });
    });
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn show<R: Runtime>(
    _app: AppHandle<R>,
    reminder: Reminder,
) -> Result<(), notify_rust::error::Error> {
    text_notification(&reminder.title, &reminder.body).show()?;
    Ok(())
}

fn text_notification(title: &str, body: &str) -> notify_rust::Notification {
    let mut notification = notify_rust::Notification::new();
    notification.appname("Taskies").summary(title).body(body);
    notification
}

#[cfg(test)]
#[path = "../tests/notifications/text.rs"]
mod text_tests;

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn maps_notification_keys_to_actions() {
        assert_eq!(action("complete"), "complete");
        assert_eq!(action("snooze"), "snooze");
        assert_eq!(action("__closed"), "dismiss");
        assert_eq!(action("default"), "open");
    }
}
