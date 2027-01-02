//! The Android task-provider bridge used by DAVx⁵ accounts.
use tauri::Runtime;
use tauri::plugin::{Builder, TauriPlugin};

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("davx")
        .setup(|_app, api| {
            api.register_android_plugin("app.taskies", "DavxPlugin")?;
            Ok(())
        })
        .build()
}
