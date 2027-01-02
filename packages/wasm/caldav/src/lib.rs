//! WebAssembly bindings to `taskies-caldav` (`docs/sync.md`, "CalDAV").
//!
//! A module of its own: the iCalendar and XML code and the time zone database are only needed
//! by calendar integrations, so the web app loads this one on demand. The typed wrapper is
//! `ts/caldav.ts` (`@taskies/wasm/caldav`). Every function is pure: the web app does the
//! HTTP with `fetch`.

use serde::Serialize;
use serde::de::DeserializeOwned;
use taskies_caldav::{
    DavRequest, DavResponse, Mapping, Multistatus, Outgoing, Pull, SyncState, dav,
};
use taskies_domain::Task;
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

#[wasm_bindgen(js_name = readPriority)]
pub fn read_priority(value: i32) -> u8 {
    taskies_caldav::mapping::decode_priority(value.into())
}

#[wasm_bindgen(js_name = writePriority)]
pub fn write_priority(priority: u8) -> Option<u8> {
    taskies_caldav::mapping::encode_priority(priority)
}

/// Supported server reminders for a known task, separate from the task's private reminders.
#[wasm_bindgen(js_name = displayReminders)]
pub fn display_reminders(ics: &str, task_id: &str) -> Result<JsValue, JsError> {
    write(&taskies_caldav::mapping::display_reminders(ics, task_id))
}

/// Reads the task of a calendar object; `local` is the device's copy, if any.
#[wasm_bindgen(js_name = readTask)]
pub fn read_task(ics: &str, mapping: JsValue, local: JsValue) -> Result<JsValue, JsError> {
    let mapping: Mapping = read(mapping)?;
    let local: Option<Task> = optional(local)?;
    let remote = taskies_caldav::read(ics, &mapping, local.as_ref())
        .map_err(|error| JsError::new(&error.to_string()))?;
    write(&remote)
}

/// Merges a task into the calendar object it came from, or makes a new one.
#[wasm_bindgen(js_name = writeTask)]
pub fn write_task(ics: Option<String>, task: JsValue, mapping: JsValue) -> Result<String, JsError> {
    let task: Task = read(task)?;
    let mapping: Mapping = read(mapping)?;
    taskies_caldav::write(ics.as_deref(), &task, &mapping)
        .map_err(|error| JsError::new(&error.to_string()))
}

#[wasm_bindgen(js_name = principalBody)]
pub fn principal_body() -> String {
    dav::principal()
}

#[wasm_bindgen(js_name = homeBody)]
pub fn home_body() -> String {
    dav::home()
}

#[wasm_bindgen(js_name = calendarsBody)]
pub fn calendars_body() -> String {
    dav::calendars()
}

#[wasm_bindgen(js_name = etagsBody)]
pub fn etags_body() -> String {
    dav::etags()
}

#[wasm_bindgen(js_name = syncBody)]
pub fn sync_body(token: Option<String>) -> String {
    dav::sync_collection(token.as_deref())
}

#[wasm_bindgen(js_name = multigetBody)]
pub fn multiget_body(hrefs: Vec<String>) -> String {
    dav::multiget(&hrefs)
}

/// `MKCALENDAR` body for a task calendar.
#[wasm_bindgen(js_name = mkcalendarBody)]
pub fn mkcalendar_body(name: &str, color: Option<String>) -> String {
    dav::mkcalendar(name, color.as_deref())
}

/// `PROPPATCH` body that renames or recolors a calendar.
#[wasm_bindgen(js_name = proppatchBody)]
pub fn proppatch_body(name: Option<String>, color: Option<String>) -> String {
    dav::proppatch(name.as_deref(), color.as_deref())
}

/// The properties a `PROPPATCH` answer did not set.
#[wasm_bindgen(js_name = refusedProperties)]
pub fn refused_properties(body: &str) -> Vec<String> {
    dav::refused(body)
}

/// The href of a new calendar for a project, in the calendar home set.
#[wasm_bindgen(js_name = calendarHref)]
pub fn calendar_href(home: &str, id: &str) -> String {
    dav::collection(home, id)
}

/// The condition a WebDAV error body names, if any.
#[wasm_bindgen(js_name = errorCondition)]
pub fn error_condition(body: &str) -> Option<String> {
    dav::condition(body)
}

/// Reads a `207 Multi-Status` body.
#[wasm_bindgen(js_name = parseMultistatus)]
pub fn parse_multistatus(xml: &str) -> Result<JsValue, JsError> {
    let multistatus = dav::parse(xml).map_err(|error| JsError::new(&error.to_string()))?;
    write(&multistatus)
}

#[wasm_bindgen(js_name = principalHref)]
pub fn principal_href(multistatus: JsValue) -> Result<Option<String>, JsError> {
    Ok(read::<Multistatus>(multistatus)?.principal())
}

#[wasm_bindgen(js_name = homeHref)]
pub fn home_href(multistatus: JsValue) -> Result<Option<String>, JsError> {
    Ok(read::<Multistatus>(multistatus)?.home())
}

#[wasm_bindgen(js_name = taskCalendars)]
pub fn task_calendars(multistatus: JsValue) -> Result<JsValue, JsError> {
    write(&read::<Multistatus>(multistatus)?.calendars())
}

#[wasm_bindgen(js_name = isTokenInvalid)]
pub fn is_token_invalid(body: &str) -> bool {
    dav::is_token_invalid(body)
}

#[wasm_bindgen(js_name = canonicalHref)]
pub fn canonical_href(href: &str) -> String {
    dav::canonical(href)
}

#[wasm_bindgen(js_name = joinHref)]
pub fn join_href(base: &str, href: &str) -> Result<String, JsError> {
    dav::join(base, href).map_err(|error| JsError::new(&error.to_string()))
}

#[wasm_bindgen(js_name = newSyncState)]
pub fn new_sync_state(href: &str) -> Result<JsValue, JsError> {
    write(&SyncState::new(href))
}

#[wasm_bindgen(js_name = isStale)]
pub fn is_stale(
    state: JsValue,
    ctag: Option<String>,
    sync_token: Option<String>,
) -> Result<bool, JsError> {
    let state: SyncState = read(state)?;
    Ok(state.is_stale(ctag.as_deref(), sync_token.as_deref()))
}

#[wasm_bindgen(js_name = planListing)]
pub fn plan_listing(
    state: JsValue,
    listing: JsValue,
    ctag: Option<String>,
) -> Result<JsValue, JsError> {
    let state: SyncState = read(state)?;
    let listing: Multistatus = read(listing)?;
    write(&taskies_caldav::plan_listing(&state, &listing, ctag))
}

#[wasm_bindgen(js_name = planSync)]
pub fn plan_sync(state: JsValue, report: JsValue) -> Result<JsValue, JsError> {
    let state: SyncState = read(state)?;
    let report: Multistatus = read(report)?;
    write(&taskies_caldav::plan_sync(&state, &report))
}

#[wasm_bindgen(js_name = mergePull)]
pub fn merge_pull(
    state: JsValue,
    pull: JsValue,
    fetched: JsValue,
    local: JsValue,
    pending: Vec<String>,
    mapping: JsValue,
) -> Result<JsValue, JsError> {
    let state: SyncState = read(state)?;
    let pull: Pull = read(pull)?;
    let fetched: Vec<DavResponse> = read(fetched)?;
    let local: Vec<Task> = read(local)?;
    let mapping: Mapping = read(mapping)?;
    let pulled = taskies_caldav::merge(state, &pull, &fetched, &local, &pending, &mapping)
        .map_err(|error| JsError::new(&error.to_string()))?;
    write(&pulled)
}

#[wasm_bindgen(js_name = planPush)]
pub fn plan_push(state: JsValue, changes: JsValue, mapping: JsValue) -> Result<JsValue, JsError> {
    let state: SyncState = read(state)?;
    let changes: Vec<Outgoing> = read(changes)?;
    let mapping: Mapping = read(mapping)?;
    write(&taskies_caldav::push(&state, &changes, &mapping))
}

#[wasm_bindgen(js_name = confirmPush)]
pub fn confirm_push(
    state: JsValue,
    request: JsValue,
    etag: Option<String>,
) -> Result<JsValue, JsError> {
    let state: SyncState = read(state)?;
    let request: DavRequest = read(request)?;
    write(&taskies_caldav::confirm(state, &request, etag))
}

#[wasm_bindgen(js_name = resolveConflict)]
pub fn resolve_conflict(
    state: JsValue,
    request: JsValue,
    current: JsValue,
    local: JsValue,
    mapping: JsValue,
) -> Result<JsValue, JsError> {
    let state: SyncState = read(state)?;
    let request: DavRequest = read(request)?;
    let current: Option<DavResponse> = optional(current)?;
    let local: Option<Task> = optional(local)?;
    let mapping: Mapping = read(mapping)?;
    let resolved =
        taskies_caldav::resolve(state, &request, current.as_ref(), local.as_ref(), &mapping)
            .map_err(|error| JsError::new(&error.to_string()))?;
    write(&resolved)
}
