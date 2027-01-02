//! WebAssembly bindings to `taskies-etesync` (`docs/sync.md`, "EteSync").
//!
//! A module of its own, loaded only for EteSync accounts. The typed wrapper is `ts/etesync.ts`
//! (`@taskies/wasm/etesync`). Every function is pure apart from randomness: the web app does the
//! HTTP with `fetch`. Keys cross the boundary as Base64 (URL-safe, unpadded) strings, request
//! and response bodies as `Uint8Array`s of MessagePack.

use js_sys::{Object, Reflect, Uint8Array};
use serde::{Deserialize, Serialize};
use taskies_etesync::EtesyncError;
use taskies_etesync::account::{self, Challenge, Session};
use taskies_etesync::collection::{self, Details, Upload, Write};
use taskies_etesync::sodium::{self, KEY_SIZE};
use wasm_bindgen::prelude::{JsError, JsValue, wasm_bindgen};

/// Randomness from the platform (`crypto.getRandomValues` in the browser).
fn system(bytes: &mut [u8]) {
    // The browser's generator does not fail; a platform without one cannot encrypt at all.
    getrandom::fill(bytes).expect("the platform has a secure random generator");
}

fn fail(error: EtesyncError) -> JsError {
    JsError::new(&error.to_string())
}

fn write<T: Serialize>(value: &T) -> Result<JsValue, JsError> {
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    value
        .serialize(&serializer)
        .map_err(|error| JsError::new(&error.to_string()))
}

fn key(value: &str) -> Result<[u8; KEY_SIZE], JsError> {
    sodium::unbase64(value)
        .and_then(|bytes| sodium::key(&bytes))
        .map_err(fail)
}

fn object(fields: &[(&str, JsValue)]) -> JsValue {
    let object = Object::new();
    for (name, value) in fields {
        // Setting a property of a plain new object does not fail.
        let _ = Reflect::set(&object, &JsValue::from_str(name), value);
    }
    object.into()
}

fn bytes(data: &[u8]) -> JsValue {
    Uint8Array::from(data).into()
}

fn upload(upload: Upload) -> JsValue {
    object(&[
        ("uid", JsValue::from_str(&upload.uid)),
        ("etag", JsValue::from_str(&upload.etag)),
        ("body", bytes(&upload.body)),
    ])
}

/// Milliseconds from JavaScript, as a whole number.
#[expect(
    clippy::cast_possible_truncation,
    reason = "times are whole milliseconds"
)]
fn millis(value: f64) -> i64 {
    value as i64
}

// Signing in.

#[wasm_bindgen(js_name = challengeBody)]
pub fn challenge_body(username: &str) -> Vec<u8> {
    account::challenge_body(username)
}

/// `{challenge, salt, version}`, the first two in Base64.
#[wasm_bindgen(js_name = readChallenge)]
pub fn read_challenge(body: &[u8]) -> Result<JsValue, JsError> {
    let Challenge {
        challenge,
        salt,
        version,
    } = account::read_challenge(body).map_err(fail)?;
    Ok(object(&[
        ("challenge", JsValue::from_str(&sodium::base64(&challenge))),
        ("salt", JsValue::from_str(&sodium::base64(&salt))),
        ("version", JsValue::from(version)),
    ]))
}

/// The main key from the password (Argon2id with 256 MiB: call it in a worker).
#[wasm_bindgen(js_name = mainKey)]
pub fn main_key(salt: &str, password: &str) -> Result<String, JsError> {
    let salt = sodium::unbase64(salt).map_err(fail)?;
    account::main_key(&salt, password)
        .map(|key| sodium::base64(&key))
        .map_err(fail)
}

/// A new account salt, Base64.
#[wasm_bindgen(js_name = newSalt)]
pub fn new_salt() -> String {
    let mut salt = [0; account::SALT_SIZE];
    system(&mut salt);
    sodium::base64(&salt)
}

#[wasm_bindgen(js_name = loginBody)]
pub fn login_body(
    main_key: &str,
    username: &str,
    challenge: &str,
    host: &str,
) -> Result<Vec<u8>, JsError> {
    let challenge = sodium::unbase64(challenge).map_err(fail)?;
    Ok(account::login_body(
        &key(main_key)?,
        username,
        &challenge,
        host,
    ))
}

/// `{token, username, accountKey}`, the key in Base64.
#[wasm_bindgen(js_name = readLogin)]
pub fn read_login(main_key: &str, body: &[u8]) -> Result<JsValue, JsError> {
    let Session {
        token,
        username,
        account_key,
    } = account::read_login(&key(main_key)?, body).map_err(fail)?;
    Ok(object(&[
        ("token", JsValue::from_str(&token)),
        ("username", JsValue::from_str(&username)),
        (
            "accountKey",
            JsValue::from_str(&sodium::base64(&account_key)),
        ),
    ]))
}

#[wasm_bindgen(js_name = signupBody)]
pub fn signup_body(
    main_key: &str,
    username: &str,
    email: &str,
    salt: &str,
) -> Result<Vec<u8>, JsError> {
    let salt = sodium::unbase64(salt).map_err(fail)?;
    account::signup_body(&key(main_key)?, username, email, &salt, &mut system).map_err(fail)
}

/// The `{code, detail}` of an error body, or `undefined`.
#[wasm_bindgen(js_name = readRefusal)]
pub fn read_refusal(body: &[u8]) -> Result<JsValue, JsError> {
    match account::read_refusal(body) {
        Some(refusal) => write(&refusal),
        None => Ok(JsValue::UNDEFINED),
    }
}

// Task lists and their items.

#[wasm_bindgen(js_name = listBody)]
pub fn list_body(account_key: &str) -> Result<Vec<u8>, JsError> {
    collection::list_body(&key(account_key)?).map_err(fail)
}

/// An `EtesyncLists`.
#[wasm_bindgen(js_name = readLists)]
pub fn read_lists(account_key: &str, body: &[u8]) -> Result<JsValue, JsError> {
    write(&collection::read_lists(&key(account_key)?, body).map_err(fail)?)
}

/// `{uid, etag, body, key}`: the body of `collection/` and the new list's sealed key.
#[wasm_bindgen(js_name = createList)]
pub fn create_list(
    account_key: &str,
    name: &str,
    color: Option<String>,
    mtime: f64,
) -> Result<JsValue, JsError> {
    let details = Details {
        name,
        color: color.as_deref(),
        mtime: millis(mtime),
    };
    let (made, sealed) =
        collection::create_body(&key(account_key)?, details, &mut system).map_err(fail)?;
    let made = upload(made);
    let _ = Reflect::set(
        &made,
        &JsValue::from_str("key"),
        &JsValue::from_str(&sealed),
    );
    Ok(made)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListUpdate {
    account_key: String,
    list_key: String,
    sealed_item: String,
    name: String,
    color: Option<String>,
    mtime: f64,
    recolor: bool,
}

/// `{uid, etag, body}`: the body of `collection/<uid>/item/transaction/` renaming a list.
#[wasm_bindgen(js_name = updateList)]
pub fn update_list(value: JsValue) -> Result<JsValue, JsError> {
    let patch: ListUpdate =
        serde_wasm_bindgen::from_value(value).map_err(|error| JsError::new(&error.to_string()))?;
    let details = Details {
        name: &patch.name,
        color: patch.color.as_deref(),
        mtime: millis(patch.mtime),
    };
    collection::update_body(
        &key(&patch.account_key)?,
        &patch.list_key,
        &patch.sealed_item,
        details,
        patch.recolor,
        &mut system,
    )
    .map(upload)
    .map_err(fail)
}

/// An `EtesyncItems`.
#[wasm_bindgen(js_name = readItems)]
pub fn read_items(account_key: &str, list_key: &str, body: &[u8]) -> Result<JsValue, JsError> {
    write(&collection::read_items(&key(account_key)?, list_key, body).map_err(fail)?)
}

/// An `EtesyncItem`.
#[wasm_bindgen(js_name = readItem)]
pub fn read_item(account_key: &str, list_key: &str, body: &[u8]) -> Result<JsValue, JsError> {
    write(&collection::read_item(&key(account_key)?, list_key, body).map_err(fail)?)
}

/// `{uid, etag, body}`: the body of `collection/<uid>/item/transaction/` writing one task. No
/// `uid` makes a new item; no `content` deletes it.
#[wasm_bindgen(js_name = itemBody)]
pub fn item_body(
    account_key: &str,
    list_key: &str,
    uid: Option<String>,
    etag: Option<String>,
    content: Option<String>,
    name: &str,
    mtime: f64,
) -> Result<JsValue, JsError> {
    let write = Write {
        uid: uid.as_deref(),
        etag: etag.as_deref(),
        content: content.as_deref(),
        name,
        mtime: millis(mtime),
    };
    collection::item_body(&key(account_key)?, list_key, write, &mut system)
        .map(upload)
        .map_err(fail)
}
