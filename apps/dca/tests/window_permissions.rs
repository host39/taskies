//! Resolve the desktop app's compiled permissions without creating a store or opening a file.

use tauri::ipc::Origin;

#[test]
fn quick_capture_can_send_tasks_but_only_main_can_access_device_data() {
    let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    let authority = context.runtime_authority_mut();
    // Each desktop WebviewWindow has the same label for its window and its webview.
    let allowed = |label: &str, command: &str| {
        authority
            .resolve_access(command, label, label, &Origin::Local)
            .is_some()
    };

    for command in [
        "store_load",
        "store_load_device",
        "store_create_secret",
        "store_write",
        "blob_get",
        "key_load",
        "backup_read",
        "open_attachment",
    ] {
        assert!(allowed("main", command), "main must allow {command}");
        assert!(!allowed("capture", command), "capture must deny {command}");
    }
    for command in [
        "plugin:event|listen",
        "plugin:event|emit_to",
        "plugin:window|hide",
    ] {
        assert!(allowed("capture", command), "capture needs {command}");
    }
}
