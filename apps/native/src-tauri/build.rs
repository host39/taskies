fn main() {
    // The Android widgets' plugin (`src/widgets.rs`, `docs/widgets.md`) lives in this app, so its
    // command permissions are generated here; `capabilities/mobile.json` grants `widgets:default`.
    let widgets = tauri_build::InlinedPlugin::new()
        .commands(&["publish", "pending", "launch"])
        .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands);
    tauri_build::try_build(tauri_build::Attributes::new().plugin("widgets", widgets))
        .expect("the Tauri build step failed");
}
