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
            "launch",
            "register_listener",
            "remove_listener",
        ])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    let alarms = tauri_build::InlinedPlugin::new()
        .commands(&[
            "schedule",
            "pending",
            "access",
            "settings",
            "register_listener",
            "remove_listener",
        ])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    // Security keys through Credential Manager (`src/credentials.rs`, `docs/e2ee.md`).
    let credentials = tauri_build::InlinedPlugin::new()
        .commands(&["support", "create", "get"])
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
            .plugin("widgets", widgets)
            .plugin("alarms", alarms)
            .plugin("credentials", credentials)
            .plugin("davx", davx),
    )
    .expect("the Tauri build step failed");
}
