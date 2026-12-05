//! The store commands the web app's `NativeStore` (`apps/web/src/store/native.ts`) invokes.

use tauri::State;
use tauri::ipc::{InvokeBody, Request, Response};

use crate::store::{Change, DEVICE_KINDS, KINDS, Records, Store, StoreError};

/// The header that names the attachment of a `blob_put` body.
const BLOB_ID: &str = "x-blob-id";

/// Logs a failure with its details and hands the web app the message.
fn logged<T>(result: Result<T, StoreError>, key: &'static str) -> Result<T, StoreError> {
    if let Err(error) = &result {
        tracing::error!(error = %error, "{key}");
    }
    result
}

#[tauri::command]
pub async fn store_load(store: State<'_, Store>) -> Result<Records, StoreError> {
    logged(store.load(&KINDS), "native.store.load.failed")
}

#[tauri::command]
pub async fn store_load_device(store: State<'_, Store>) -> Result<Records, StoreError> {
    logged(store.load(&DEVICE_KINDS), "native.store.load-device.failed")
}

#[tauri::command]
pub async fn store_write(store: State<'_, Store>, change: Change) -> Result<(), StoreError> {
    logged(store.write(change), "native.store.write.failed")
}

/// The bytes after a one-byte flag: `1` when the blob is on this device, `0` when it is not.
#[tauri::command]
pub async fn blob_get(store: State<'_, Store>, id: String) -> Result<Response, StoreError> {
    let blob = logged(store.blob(&id), "native.store.blob-get.failed")?;
    Ok(Response::new(match blob {
        Some(bytes) => [&[1u8][..], &bytes].concat(),
        None => vec![0],
    }))
}

/// The body is the raw bytes; the `x-blob-id` header names the attachment.
#[tauri::command]
pub async fn blob_put(store: State<'_, Store>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Send the blob as raw bytes.".to_owned());
    };
    let id = request
        .headers()
        .get(BLOB_ID)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| format!("Name the blob in the `{BLOB_ID}` header."))?;
    logged(store.put_blob(id, bytes), "native.store.blob-put.failed").map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn blob_delete(store: State<'_, Store>, ids: Vec<String>) -> Result<(), StoreError> {
    logged(store.delete_blobs(&ids), "native.store.blob-delete.failed")
}

#[tauri::command]
pub async fn blob_ids(store: State<'_, Store>) -> Result<Vec<String>, StoreError> {
    logged(store.blob_ids(), "native.store.blob-ids.failed")
}
