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

/// What the person pressed, or a notification dismissal.
#[cfg(target_os = "linux")]
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    pub task_id: String,
    pub action: &'static str,
    pub occurrence: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notification_id: Option<String>,
}

#[cfg(target_os = "linux")]
pub const EVENT: &str = "reminder-action";

#[cfg(target_os = "linux")]
static NEXT_NOTIFICATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The web app's name for a notification server's action key.
#[cfg(target_os = "linux")]
fn action(key: &str) -> &'static str {
    match key {
        "complete" => "complete",
        "snooze" => "snooze",
        "snooze-options" => "snooze-options",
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
    use std::sync::atomic::Ordering;

    use notify_rust::{Hint, Notification, Timeout, Urgency};
    use tauri::{Emitter, Listener, async_runtime};

    let mut notification = Notification::new();
    notification
        .appname("Taskies")
        .summary(&reminder.title)
        .body(&reminder.body)
        .icon("taskies")
        // The Linux packages install Taskies.desktop and the taskies theme icon.
        .hint(Hint::DesktopEntry("Taskies".to_owned()))
        .hint(Hint::Category("reminder".to_owned()))
        .hint(Hint::Resident(true))
        .action("default", "Open")
        .action("complete", "Complete")
        .action("snooze", "Snooze 15 min")
        .action("snooze-options", "Snooze Options");
    if reminder.sticky {
        // The alarm sound of the freedesktop sound theme; the app beeps on its own as well.
        notification
            .urgency(Urgency::Critical)
            .timeout(Timeout::Never)
            .hint(Hint::SoundName("alarm-clock-elapsed".to_owned()));
    }
    let handle = notification.show()?;
    let notification_id = NEXT_NOTIFICATION
        .fetch_add(1, Ordering::Relaxed)
        .to_string();
    async_runtime::spawn(async move {
        let (accept, mut accepted) = async_runtime::channel(1);
        let mut listener = None;
        while let Some(selected) = next_action(&handle, &mut accepted).await {
            if matches!(selected, "open" | "snooze-options") {
                taskies_native::show(&app);
            }
            if selected == "snooze-options" && listener.is_none() {
                let accept = accept.clone();
                let event = format!("reminder-snooze-accepted/{notification_id}");
                listener = Some(app.once(event, move |_| {
                    let _ = accept.try_send(());
                }));
            }
            let event = Action {
                task_id: reminder.task_id.clone(),
                action: selected,
                occurrence: reminder.occurrence.clone(),
                notification_id: (selected == "snooze-options").then(|| notification_id.clone()),
            };
            if let Err(error) = app.emit(EVENT, event) {
                tracing::warn!(error = %error, "native.notify.emit.failed");
            }
            // Choosing options keeps the original notification available if the dialog is canceled.
            if selected != "snooze-options" {
                if selected != "dismiss" {
                    handle.close_async().await;
                }
                break;
            }
        }
        if let Some(listener) = listener {
            app.unlisten(listener);
        }
    });
    Ok(())
}

#[cfg(target_os = "linux")]
async fn next_action(
    handle: &notify_rust::NotificationHandle,
    accepted: &mut tauri::async_runtime::Receiver<()>,
) -> Option<&'static str> {
    use std::future::{Future, poll_fn};
    use std::pin::pin;
    use std::task::Poll;

    use notify_rust::{CloseReason, NotificationResponse};

    let mut selected = None;
    let saved = {
        let mut wait = pin!(handle.wait_for_action_async(|response| {
            selected = match response {
                NotificationResponse::Default => Some("open"),
                NotificationResponse::Action(key) => Some(action(key)),
                NotificationResponse::Closed(CloseReason::CloseAction)
                | NotificationResponse::Reply(_) => None,
                NotificationResponse::Closed(_) => Some("dismiss"),
            };
        }));
        poll_fn(|context| {
            // The acknowledgement can arrive while a D-Bus response is being registered.
            if matches!(accepted.poll_recv(context), Poll::Ready(Some(()))) {
                return Poll::Ready(true);
            }
            wait.as_mut().poll(context).map(|()| false)
        })
        .await
    };
    if saved {
        handle.close_async().await;
        return None;
    }
    selected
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
        assert_eq!(action("snooze-options"), "snooze-options");
        assert_eq!(action("__closed"), "dismiss");
        assert_eq!(action("default"), "open");
    }
}
