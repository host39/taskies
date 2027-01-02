const COMMANDS: &[&str] = &[
    "store_load",
    "store_load_device",
    "store_create_secret",
    "store_write",
    "blob_get",
    "blob_put",
    "blob_delete",
    "blob_ids",
    "key_load",
    "key_save",
    "key_remove",
    "open_attachment",
    "backup_folder",
    "backup_list",
    "backup_write",
    "backup_read",
    "backup_remove",
    "backup_schedule_get",
    "backup_schedule_save",
];

fn main() {
    // The Android plugins that live in this app (`src/widgets.rs`, `docs/widgets.md`;
    // `src/alarms.rs`, `docs/reminders.md`; `src/credentials.rs`, `docs/e2ee.md`), so their
    // command permissions are generated here; `capabilities/mobile.json` grants `widgets:default`,
    // `alarms:default`, and `credentials:default`.
    let widgets = tauri_build::InlinedPlugin::new()
        .commands(&[
            "publish",
            "pending",
            "captured",
            "ack_pending",
            "ack_captured",
            "launch",
            "register_listener",
            "remove_listener",
        ])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    let alarms = tauri_build::InlinedPlugin::new()
        .commands(&[
            "schedule",
            "pending",
            "ack",
            "access",
            "settings",
            "register_listener",
            "remove_listener",
        ])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    // Security keys through Credential Manager (`src/credentials.rs`, `docs/e2ee.md`).
    let credentials = tauri_build::InlinedPlugin::new()
        .commands(&["support", "create", "get", "recovery_screen"])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    let davx = tauri_build::InlinedPlugin::new()
        .commands(&[
            "providers",
            "permission",
            "choose_account",
            "lists",
            "tasks",
            "write",
        ])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))
            .plugin("widgets", widgets)
            .plugin("alarms", alarms)
            .plugin("credentials", credentials)
            .plugin("davx", davx),
    )
    .expect("the Tauri build step failed");
}
