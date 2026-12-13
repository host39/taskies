//! WebAssembly bindings to `taskies-webdav` (`docs/sync.md`, "WebDAV").
//!
//! A module of its own, loaded only for WebDAV accounts. The typed wrapper is `ts/webdav.ts`
//! (`@taskies/wasm/webdav`). Every function is pure: the web app does the HTTP with `fetch`.

use serde::Serialize;
use serde::de::DeserializeOwned;
use taskies_caldav::dav;
use taskies_domain::sync::Kind;
use taskies_webdav::{Fetched, Outgoing, Pending, Request, State};
use wasm_bindgen::prelude::{JsError, JsValue, wasm_bindgen};

fn read<T: DeserializeOwned>(value: JsValue) -> Result<T, JsError> {
    serde_wasm_bindgen::from_value(value).map_err(|error| JsError::new(&error.to_string()))
}

fn optional<T: DeserializeOwned>(value: JsValue) -> Result<Option<T>, JsError> {
    if value.is_null() || value.is_undefined() {
        return Ok(None);
    }
    read(value).map(Some)
}

fn write<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    value
        .serialize(&serializer)
        .map_err(|error| JsError::new(&error.to_string()))
}

fn kind(name: &str) -> Result<Kind, JsError> {
    Kind::parse(name).ok_or_else(|| JsError::new(&format!("unknown record kind {name}")))
}

/// The record kinds, in the order the folders are listed.
#[wasm_bindgen(js_name = recordKinds)]
pub fn record_kinds() -> Vec<String> {
    Kind::ALL
        .iter()
        .map(|kind| kind.as_str().to_owned())
        .collect()
}

/// The folders to make before the first sync, parents first.
#[wasm_bindgen(js_name = folderHrefs)]
pub fn folder_hrefs(url: &str) -> Vec<String> {
    taskies_webdav::folders(url)
}

#[wasm_bindgen(js_name = rootHref)]
pub fn root_href(url: &str) -> String {
    taskies_webdav::root(url)
}

#[wasm_bindgen(js_name = folderHref)]
pub fn folder_href(url: &str, name: &str) -> Result<String, JsError> {
    Ok(taskies_webdav::folder(url, kind(name)?))
}

#[wasm_bindgen(js_name = blobHref)]
pub fn blob_href(url: &str, id: &str) -> String {
    taskies_webdav::blob(url, id)
}

#[wasm_bindgen(js_name = etagsBody)]
pub fn etags_body() -> String {
    dav::etags()
}

#[wasm_bindgen(js_name = parseMultistatus)]
pub fn parse_multistatus(xml: &str) -> Result<JsValue, JsError> {
    let parsed = dav::parse(xml).map_err(|error| JsError::new(&error.to_string()))?;
    write(&parsed)
}

#[wasm_bindgen(js_name = joinHref)]
pub fn join_href(base: &str, href: &str) -> String {
    dav::join(base, href)
}

#[wasm_bindgen(js_name = canonicalHref)]
pub fn canonical_href(href: &str) -> String {
    dav::canonical(href)
}

#[wasm_bindgen(js_name = planFolder)]
pub fn plan_folder(
    state: JsValue,
    url: &str,
    name: &str,
    listing: JsValue,
) -> Result<JsValue, JsError> {
    let state: State = optional(state)?.unwrap_or_default();
    write(&taskies_webdav::plan(
        &state,
        url,
        kind(name)?,
        &read(listing)?,
    ))
}

#[wasm_bindgen(js_name = mergeFiles)]
pub fn merge_files(
    state: JsValue,
    fetched: JsValue,
    removed: Vec<String>,
    pending: JsValue,
) -> Result<JsValue, JsError> {
    let state: State = optional(state)?.unwrap_or_default();
    let fetched: Vec<Fetched> = read(fetched)?;
    let pending: Vec<Pending> = read(pending)?;
    write(&taskies_webdav::merge(state, &fetched, &removed, &pending))
}

#[wasm_bindgen(js_name = planUploads)]
pub fn plan_uploads(state: JsValue, url: &str, changes: JsValue) -> Result<JsValue, JsError> {
    let state: State = optional(state)?.unwrap_or_default();
    let changes: Vec<Outgoing> = read(changes)?;
    write(&taskies_webdav::push(&state, url, &changes))
}

#[wasm_bindgen(js_name = confirmUpload)]
pub fn confirm_upload(
    state: JsValue,
    request: JsValue,
    etag: Option<String>,
) -> Result<JsValue, JsError> {
    let state: State = optional(state)?.unwrap_or_default();
    let request: Request = read(request)?;
    write(&taskies_webdav::confirm(state, &request, etag))
}

#[wasm_bindgen(js_name = resolveUpload)]
pub fn resolve_upload(
    state: JsValue,
    request: JsValue,
    current: JsValue,
    local: JsValue,
) -> Result<JsValue, JsError> {
    let state: State = optional(state)?.unwrap_or_default();
    let request: Request = read(request)?;
    let current: Option<Fetched> = optional(current)?;
    let local: Outgoing = read(local)?;
    write(&taskies_webdav::resolve(
        state,
        &request,
        current.as_ref(),
        &local,
    ))
}
