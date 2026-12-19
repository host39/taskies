//! Android home screen widgets and quick capture (`docs/widgets.md`). The widgets and the
//! commands the web app calls (`publish`, `pending`, `captured`, `launch`) are Kotlin, in
//! `gen/android` (`WidgetPlugin.kt`); this plugin only registers that class, so
//! `plugin:widgets|<command>` reaches it.

use tauri::Runtime;
use tauri::plugin::{Builder, TauriPlugin};

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("widgets")
        .setup(|_app, api| {
            api.register_android_plugin("app.taskies", "WidgetPlugin")?;
            Ok(())
        })
        .build()
}
