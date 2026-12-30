//! The store commands the web app's `NativeStore` (`apps/web/src/store/native.ts`) invokes.

use std::borrow::Cow;

use serde::Deserialize;
use tauri::State;
use tauri::ipc::{InvokeBody, Request, Response};

use crate::store::{
    BlobBatch, Change, DeviceRecords, KINDS, ReadScope, Records, Rows, Store, StoreError,
};

/// The header that names the attachment of a `blob_put` body.
const BLOB_ID: &str = "x-blob-id";
const BLOB_BATCH: &str = "x-blob-batch";
const BLOB_CHECKSUM: &str = "x-blob-checksum";

/// The bytes of a command body. Desktop web views send a `Uint8Array` as a raw body; Android's
/// web view cannot read request bodies, so Tauri posts it as a JSON array of numbers there.
pub fn bytes<'a>(body: &'a InvokeBody, what: &str) -> Result<Cow<'a, [u8]>, String> {
    match body {
        InvokeBody::Raw(bytes) => Ok(Cow::Borrowed(bytes)),
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value)
            .map(Cow::Owned)
            .map_err(|_| format!("Send the {what} as bytes.")),
    }
}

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
pub async fn store_load_device(
    store: State<'_, Store>,
    scope: Option<ReadScope>,
) -> Result<DeviceRecords, StoreError> {
    let store = store.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        store.device_snapshot(scope.unwrap_or_default())
    })
    .await
    .map_err(|_| StoreError::Interrupted)?;
    logged(result, "native.store.load-device.failed")
}

#[tauri::command]
pub async fn store_create_secret(
    store: State<'_, Store>,
    id: String,
    secret: String,
) -> Result<bool, StoreError> {
    let store = store.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || store.create_secret(&id, &secret))
        .await
        .map_err(|_| StoreError::Interrupted)?;
    logged(result, "native.store.secret-create.failed")
}

#[tauri::command]
pub async fn store_write(
    store: State<'_, Store>,
    change: Change,
    expected_tasks: Option<Rows>,
    blob_batch: Option<BlobBatch>,
    expected_revision: Option<i64>,
) -> Result<Option<i64>, StoreError> {
    let store = store.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        store.write_sync(
            change,
            expected_tasks.as_ref(),
            expected_revision,
            blob_batch.as_ref(),
        )
    })
    .await
    .map_err(|_| StoreError::Interrupted)?;
    logged(result, "native.store.write.failed")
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

/// The body is the bytes (`bytes`); the `x-blob-id` header names the attachment.
#[tauri::command]
pub async fn blob_put(store: State<'_, Store>, request: Request<'_>) -> Result<bool, String> {
    let bytes = bytes(request.body(), "attachment")?;
    let id = request
        .headers()
        .get(BLOB_ID)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| format!("Name the blob in the `{BLOB_ID}` header."))?;
    let batch = request
        .headers()
        .get(BLOB_BATCH)
        .and_then(|value| value.to_str().ok());
    let checksum = request
        .headers()
        .get(BLOB_CHECKSUM)
        .and_then(|value| value.to_str().ok());
    let written = match (batch, checksum) {
        (Some(batch), _) => store.stage_blob(batch, id, &bytes).map(|()| true),
        (None, Some(checksum)) => store.cache_blob(id, &bytes, checksum),
        (None, None) => store.put_blob(id, &bytes).map(|()| true),
    };
    logged(written, "native.store.blob-put.failed").map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn blob_delete(
    store: State<'_, Store>,
    ids: Vec<String>,
    batch: Option<String>,
) -> Result<(), StoreError> {
    let result = match batch {
        Some(batch) => store.discard_blob_batch(&batch),
        None => store.delete_blobs(&ids),
    };
    logged(result, "native.store.blob-delete.failed")
}

#[tauri::command]
pub async fn blob_ids(store: State<'_, Store>) -> Result<Vec<String>, StoreError> {
    logged(store.blob_ids(), "native.store.blob-ids.failed")
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tauri::ipc::InvokeBody;

    use crate::commands::bytes;

    #[test]
    fn reads_raw_bodies() {
        let body = InvokeBody::Raw(vec![1, 2, 255]);
        assert_eq!(bytes(&body, "attachment").unwrap().as_ref(), &[1, 2, 255]);
    }

    #[test]
    fn reads_android_json_bodies() {
        let body = InvokeBody::Json(json!([1, 2, 255]));
        assert_eq!(bytes(&body, "attachment").unwrap().as_ref(), &[1, 2, 255]);
    }

    #[test]
    fn refuses_other_json() {
        let body = InvokeBody::Json(json!({ "id": "a" }));
        assert_eq!(
            bytes(&body, "attachment").unwrap_err(),
            "Send the attachment as bytes."
        );
    }
}
