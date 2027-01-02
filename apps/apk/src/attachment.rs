use tauri::ipc::Request;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime, State, Wry};

pub(crate) struct Opener<R: Runtime>(PluginHandle<R>);

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("attachment")
        .setup(|app, api| {
            app.manage(Opener(
                api.register_android_plugin("app.taskies", "AttachmentPlugin")?,
            ));
            Ok(())
        })
        .build()
}

#[tauri::command]
pub(crate) async fn open_attachment(
    app: AppHandle,
    opener: State<'_, Opener<Wry>>,
    request: Request<'_>,
) -> Result<(), String> {
    let opened = taskies_native::attachment::stage(&app, request)?;
    let path = opened.path.to_str().ok_or("Invalid attachment path.")?;
    opener
        .0
        .run_mobile_plugin_async::<()>("view", serde_json::json!({ "path": path }))
        .await
        .map_err(|_| "No system application could open this attachment.")?;
    opened.expire();
    Ok(())
}
