//! Bindings to the encryption of records and attachment files (`taskies-crypto`,
//! `docs/e2ee.md`). Keys cross as `{ kid, key }`. Files are sealed and opened one chunk at a
//! time, so the app never holds a whole one here.

use rsauth::vault::{FILE_CHUNK_BYTES, FILE_HEADER_BYTES, Keys, RetiredKey, SEALED_CHUNK_BYTES};
use serde_json::Value;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

use crate::vault::{cached, keys};
use crate::{read, system, thrown, write};

#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = listGroup)]
pub fn list_group(owner: &str, list: &str) -> String {
    taskies_crypto::list_group(owner, list)
}

/// True when a record's data claims to be encrypted (has a `sealed` field).
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = isEnvelope)]
pub fn is_envelope(data: JsValue) -> bool {
    read::<Value>(data).is_ok_and(|value| taskies_crypto::claims(&value))
}

/// Encrypts the data of record `kind` / `id`.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = sealRecord)]
pub fn seal_record(held: JsValue, kind: &str, id: &str, data: JsValue) -> Result<JsValue, JsValue> {
    let data: Value = read(data)?;
    let envelope =
        taskies_crypto::seal(&keys(held)?, &mut system, kind, id, &data).map_err(thrown)?;
    write(&envelope)
}

/// Decrypts a record's envelope. Throws `OtherKey`, `Damaged` or `Invalid`.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = openRecord)]
pub fn open_record(
    held: JsValue,
    kind: &str,
    id: &str,
    envelope: JsValue,
) -> Result<JsValue, JsValue> {
    let envelope = taskies_crypto::parse(&read(envelope)?).map_err(thrown)?;
    write(&taskies_crypto::open(&keys(held)?, kind, id, &envelope).map_err(thrown)?)
}

/// The keys that `held` replaced, newest first, from the account's retired keys.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = olderKeys)]
pub fn older_keys(held: JsValue, retired: JsValue) -> Result<JsValue, JsValue> {
    let retired: Vec<RetiredKey> = read(retired)?;
    let older = taskies_crypto::older(&keys(held)?, &retired)
        .iter()
        .map(cached)
        .collect::<Result<Vec<_>, _>>()?;
    write(&older)
}

/// Generates a key to keep inside an encrypted attachment record.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = newFileKey)]
pub fn new_file_key() -> String {
    Keys::generate(&mut system).export().to_string()
}

/// Reads an attachment record's exported file key for the streaming file functions.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = importFileKey)]
pub fn import_file_key(text: &str) -> Result<JsValue, JsValue> {
    let keys = Keys::import(text).map_err(thrown)?;
    write(&cached(&keys)?)
}

/// Bytes in front of the first chunk of an encrypted file.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = fileHeaderBytes)]
pub fn file_header_bytes() -> usize {
    FILE_HEADER_BYTES
}

/// Bytes of a file's full chunk.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = fileChunkBytes)]
pub fn file_chunk_bytes() -> usize {
    FILE_CHUNK_BYTES
}

/// Bytes of a full chunk once encrypted.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = sealedChunkBytes)]
pub fn sealed_chunk_bytes() -> usize {
    SEALED_CHUNK_BYTES
}

/// True when `header` starts an encrypted file of `size` bytes.
#[expect(
    unreachable_pub,
    reason = "This function is a public JavaScript export"
)]
#[wasm_bindgen(js_name = isSealedFile)]
pub fn is_sealed_file(header: &[u8], size: f64) -> bool {
    taskies_crypto::is_sealed_file(header, size as u64)
}

/// Encrypts one attachment file, chunk by chunk in order.
#[wasm_bindgen]
pub struct FileSealer(rsauth::vault::FileSealer);

impl std::fmt::Debug for FileSealer {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("FileSealer").finish_non_exhaustive()
    }
}

#[wasm_bindgen]
impl FileSealer {
    #[wasm_bindgen(constructor)]
    pub fn new(held: JsValue, id: &str) -> Result<Self, JsValue> {
        Ok(Self(taskies_crypto::seal_file(
            &keys(held)?,
            &mut system,
            id,
        )))
    }

    /// The first bytes of the encrypted file.
    pub fn header(&self) -> Vec<u8> {
        self.0.header().to_vec()
    }

    /// Encrypts the next chunk: `fileChunkBytes`, fewer only for the last one.
    pub fn seal(&mut self, chunk: &[u8], last: bool) -> Result<Vec<u8>, JsValue> {
        self.0.seal(chunk, last).map_err(thrown)
    }
}

/// Decrypts one attachment file, chunk by chunk.
#[wasm_bindgen]
pub struct FileOpener(rsauth::vault::FileOpener);

impl std::fmt::Debug for FileOpener {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("FileOpener").finish_non_exhaustive()
    }
}

#[wasm_bindgen]
impl FileOpener {
    /// Reads the header of a file of `size` encrypted bytes. Throws `Damaged`.
    #[wasm_bindgen(constructor)]
    pub fn new(held: JsValue, id: &str, header: &[u8], size: f64) -> Result<Self, JsValue> {
        taskies_crypto::open_file(&keys(held)?, id, header, size as u64)
            .map(Self)
            .map_err(thrown)
    }

    pub fn chunks(&self) -> f64 {
        self.0.chunks() as f64
    }

    /// Decrypts chunk `index`. Throws `Damaged`.
    pub fn open(&self, index: f64, sealed: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.0
            .open(index as u64, sealed)
            .map(|chunk| chunk.to_vec())
            .map_err(thrown)
    }
}
