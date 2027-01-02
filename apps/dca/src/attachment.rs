use tauri::AppHandle;
use tauri::ipc::Request;
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
pub(crate) fn open_attachment(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let opened = taskies_native::attachment::stage(&app, request)?;
    let path = opened.path.to_str().ok_or("Invalid attachment path.")?;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|_| "No system application could open this attachment.")?;
    opened.expire();
    Ok(())
}
