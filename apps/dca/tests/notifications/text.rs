use super::*;

#[test]
fn windows_and_macos_send_text_without_buttons() {
    for sticky in [false, true] {
        let reminder = Reminder {
            task_id: "test-task".to_owned(),
            title: "Take a walk".to_owned(),
            body: "Today at 9:30".to_owned(),
            sticky,
            #[cfg(target_os = "linux")]
            occurrence: None,
        };
        let notification = text_notification(&reminder.title, &reminder.body);
        assert_eq!(notification.summary, reminder.title);
        assert_eq!(notification.body, reminder.body);
        assert!(notification.actions.is_empty());
    }
}
