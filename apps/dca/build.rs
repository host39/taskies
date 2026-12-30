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
    "notify",
    "notify_summary",
    "tray_timer",
    "oidc_listen",
    "backup_folder",
    "backup_pick",
    "backup_reset",
    "backup_list",
    "backup_write",
    "backup_read",
    "backup_remove",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("the Tauri build step failed");
}
